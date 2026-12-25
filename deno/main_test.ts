/**
 * Tests for the Deno relay: path forwarding and the fail-closed secret guard.
 *
 * Run with `deno task test` (from this folder) or
 * `deno test --allow-env openai-proxy/deno/main_test.ts`.
 *
 * `globalThis.fetch` is stubbed so nothing ever leaves the machine; the stub
 * records the URL/method/headers/body the proxy would have sent upstream.
 */
import { assert, assertEquals } from "jsr:@std/assert@^1.0.19";
import {
  bearerKey,
  DEFAULT_TIMEOUT_MS,
  extractModel,
  FCM_PATHS,
  handleRequest,
  isFcmMessageBody,
  isFcmTokenBody,
  isFetchTargetAllowed,
  isModelAllowed,
  parseAllowedModels,
  type RealtimeDeps,
  type RelaySocket,
  resolveFcmTarget,
  resolveTelegramPath,
  resolveUpstreamPath,
  resolveZernioPath,
  safeEqual,
  WEBPUSH_HOSTS,
  webPushTarget,
  ZERNIO_PATHS,
} from "./main.ts";

const SECRET = "s3cret-value";
const KEY = "Bearer sk-test-key";

function env(vars: Record<string, string> = {}) {
  return { get: (key: string) => vars[key] };
}

interface Captured {
  url: string;
  init: RequestInit;
}

/** Swap in a fake upstream; returns the capture slot and a restore function. */
function stubFetch(response: () => Response | Promise<Response>) {
  const captured: Captured[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(response());
  }) as typeof fetch;
  return {
    captured,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function okJson() {
  return new Response(JSON.stringify({ id: "chatcmpl-1" }), {
    status: 200,
    headers: { "content-type": "application/json", "content-length": "20" },
  });
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://ai.bookora.net${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: KEY, ...headers },
    body: JSON.stringify(body),
  });
}

// --- pure helpers ----------------------------------------------------------

Deno.test("resolveUpstreamPath keeps the whole /v1 path on every host shape", () => {
  assertEquals(resolveUpstreamPath("/v1/chat/completions"), "/v1/chat/completions");
  assertEquals(resolveUpstreamPath("/v1/responses"), "/v1/responses");
  assertEquals(resolveUpstreamPath("/v1/embeddings"), "/v1/embeddings");
  assertEquals(resolveUpstreamPath("/v1/models/gpt-4.1-mini"), "/v1/models/gpt-4.1-mini");
  // Netlify shapes
  assertEquals(resolveUpstreamPath("/ai/v1/chat/completions"), "/v1/chat/completions");
  assertEquals(
    resolveUpstreamPath("/.netlify/functions/proxy/v1/chat/completions"),
    "/v1/chat/completions",
  );
  // Not an API path
  assertEquals(resolveUpstreamPath("/"), null);
  assertEquals(resolveUpstreamPath("/wp-login.php"), null);
});

Deno.test("safeEqual compares exactly", () => {
  assert(safeEqual("abc", "abc"));
  assert(!safeEqual("abc", "abd"));
  assert(!safeEqual("abc", "abcd"));
  assert(!safeEqual(null, "abc"));
  assert(!safeEqual(undefined, undefined));
});

Deno.test("parseAllowedModels trims and drops empties", () => {
  assertEquals([...parseAllowedModels(" gpt-4.1-mini , gpt-4.1 ,")], ["gpt-4.1-mini", "gpt-4.1"]);
  assertEquals(parseAllowedModels(undefined).size, 0);
});

Deno.test("extractModel only reads JSON bodies", () => {
  const bytes = new TextEncoder().encode('{"model":"gpt-4.1-mini"}');
  assertEquals(extractModel(bytes, "application/json"), "gpt-4.1-mini");
  assertEquals(extractModel(bytes, "multipart/form-data; boundary=x"), null);
  assertEquals(extractModel(new TextEncoder().encode("not json"), "application/json"), null);
  assertEquals(extractModel(null, "application/json"), null);
});

// --- secret guard ----------------------------------------------------------

Deno.test("secret guard rejects a missing or wrong x-proxy-secret", async () => {
  const stub = stubFetch(okJson);
  try {
    const missing = await handleRequest(
      post("/v1/chat/completions", { model: "gpt-4.1-mini" }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(missing.status, 403);
    assertEquals((await missing.json()).error.code, "invalid_proxy_secret");

    const wrong = await handleRequest(
      post("/v1/chat/completions", {}, { "x-proxy-secret": "nope" }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(wrong.status, 403);

    // Nothing was forwarded upstream.
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("secret guard passes with the right header and forwards upstream", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      post("/v1/chat/completions", { model: "gpt-4.1-mini" }, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 200);
    assertEquals(stub.captured.length, 1);
    assertEquals(stub.captured[0].url, "https://api.openai.com/v1/chat/completions");
  } finally {
    stub.restore();
  }
});

// The guard used to be `if (secret && !safeEqual(...))`, so a deploy that forgot
// the variable served EVERY caller: an open, anonymising relay to api.openai.com
// on our hostname, at a public Deno Deploy URL. It now fails CLOSED.
Deno.test("an unset PROXY_SECRET refuses to serve instead of relaying", async () => {
  const stub = stubFetch(okJson);
  try {
    const cases: Record<string, string>[] = [{}, { PROXY_SECRET: "" }, { PROXY_SECRET: "   " }];
    for (const vars of cases) {
      const res = await handleRequest(
        post("/v1/models", {}, { "x-proxy-secret": SECRET }),
        env(vars),
      );
      assertEquals(res.status, 503);
      assertEquals((await res.json()).error.code, "proxy_not_configured");
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/healthz reports the misconfiguration loudly instead of answering ok", async () => {
  const res = await handleRequest(new Request("https://ai.bookora.net/healthz"), env());
  assertEquals(res.status, 503);
  const body = await res.json();
  assertEquals(body.status, "misconfigured");
  assert(String(body.error).includes("PROXY_SECRET"));
});

// --- path forwarding -------------------------------------------------------

Deno.test("query string and method survive the hop", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      new Request("https://ai.bookora.net/v1/models?limit=5", {
        headers: { authorization: KEY, "x-proxy-secret": SECRET },
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 200);
    assertEquals(stub.captured[0].url, "https://api.openai.com/v1/models?limit=5");
    assertEquals(stub.captured[0].init.method, "GET");
  } finally {
    stub.restore();
  }
});

Deno.test("a non-/v1 path is a 404 and never reaches upstream", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      new Request("https://ai.bookora.net/admin", {
        headers: { authorization: KEY, "x-proxy-secret": SECRET },
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 404);
    assertEquals((await res.json()).error.code, "unknown_path");
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/healthz answers without the secret and without touching upstream", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      new Request("https://ai.bookora.net/healthz"),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 200);
    assertEquals((await res.json()).status, "ok");
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

// --- key handling, limits, streaming ---------------------------------------

Deno.test("the Authorization header is forwarded, never stored", async () => {
  const stub = stubFetch(okJson);
  try {
    await handleRequest(
      post("/v1/responses", { model: "gpt-4.1-mini" }, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET }),
    );
    const headers = stub.captured[0].init.headers as Headers;
    assertEquals(headers.get("authorization"), KEY);
    // Guard header must not leak to OpenAI.
    assertEquals(headers.get("x-proxy-secret"), null);
  } finally {
    stub.restore();
  }
});

Deno.test("a request without Authorization is rejected with 401", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      new Request("https://ai.bookora.net/v1/models", {
        headers: { "x-proxy-secret": SECRET },
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 401);
    assertEquals((await res.json()).error.code, "missing_authorization");
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("the model allowlist blocks unlisted models only when configured", async () => {
  const stub = stubFetch(okJson);
  try {
    const blocked = await handleRequest(
      post("/v1/chat/completions", { model: "o3-pro" }, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: "gpt-4.1-mini,gpt-4.1" }),
    );
    assertEquals(blocked.status, 403);
    assertEquals((await blocked.json()).error.code, "model_not_allowed");
    assertEquals(stub.captured.length, 0);

    const allowed = await handleRequest(
      post("/v1/chat/completions", { model: "gpt-4.1" }, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: "gpt-4.1-mini,gpt-4.1" }),
    );
    assertEquals(allowed.status, 200);
    assertEquals(stub.captured.length, 1);
  } finally {
    stub.restore();
  }
});

Deno.test("oversized bodies are rejected with 413", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      post("/v1/chat/completions", { model: "gpt-4.1-mini", input: "x".repeat(500) }, {
        "x-proxy-secret": SECRET,
      }),
      env({ PROXY_SECRET: SECRET, MAX_BODY_BYTES: "100" }),
    );
    assertEquals(res.status, 413);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("upstream errors are relayed verbatim with their status", async () => {
  const stub = stubFetch(() =>
    new Response(
      JSON.stringify({
        error: { message: "Incorrect API key provided.", type: "invalid_request_error" },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    )
  );
  try {
    const res = await handleRequest(
      post("/v1/chat/completions", { model: "gpt-4.1-mini" }, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 401);
    assertEquals((await res.json()).error.message, "Incorrect API key provided.");
  } finally {
    stub.restore();
  }
});

Deno.test("SSE responses stream through with the upstream content-type", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"سلام"}}]}\n\n',
    "data: [DONE]\n\n",
  ];
  const stub = stubFetch(() => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream", "content-encoding": "gzip" },
    });
  });
  try {
    const res = await handleRequest(
      post("/v1/chat/completions", { model: "gpt-4.1-mini", stream: true }, {
        "x-proxy-secret": SECRET,
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.headers.get("content-type"), "text/event-stream");
    // The runtime already decoded the body — a stale content-encoding must not survive.
    assertEquals(res.headers.get("content-encoding"), null);
    assertEquals(res.headers.get("x-accel-buffering"), "no");
    assertEquals(await res.text(), chunks.join(""));
  } finally {
    stub.restore();
  }
});

Deno.test("an unreachable upstream becomes a 502 with a clear body", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error("dns failure"))) as typeof fetch;
  try {
    const res = await handleRequest(
      post("/v1/chat/completions", { model: "gpt-4.1-mini" }, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 502);
    const body = await res.json();
    assertEquals(body.error.code, "upstream_unreachable");
    assert(body.error.message.includes("dns failure"));
  } finally {
    globalThis.fetch = original;
  }
});

// --- Responses API, background polling -------------------------------------
//
// The backend creates a background response, polls it by id and may cancel it.
// The poll and the cancel carry no model, so the allowlist must let them through;
// the create carries the alias, which a `prefix*` entry has to admit.

const RESPONSES_ALLOWLIST = "gpt-6.1-sol,gpt-5*,gpt-4.1";

Deno.test("isModelAllowed matches exact entries and trailing-* prefixes only", () => {
  const allowed = parseAllowedModels(RESPONSES_ALLOWLIST);
  assert(isModelAllowed("gpt-5", allowed));
  assert(isModelAllowed("gpt-5-mini", allowed));
  assert(isModelAllowed("gpt-5-2025-08-07", allowed));
  assert(isModelAllowed("gpt-4.1", allowed));
  assert(isModelAllowed("gpt-6.1-sol", allowed));
  assert(!isModelAllowed("gpt-6-astra", allowed));
  // An exact entry is not a prefix, and a wildcard never leaks to another family.
  assert(!isModelAllowed("gpt-4.1-mini", allowed));
  assert(!isModelAllowed("gpt-4.1-2025-04-14", allowed));
  assert(!isModelAllowed("o3-pro", allowed));
  assert(!isModelAllowed("gpt-4o", allowed));
  // No allowlist configured: everything passes.
  assert(isModelAllowed("anything", parseAllowedModels(undefined)));
});

for (const path of ["/v1/responses", "/v1/chat/completions"]) {
  Deno.test(`gpt-6.1-sol passes the content-model allowlist at ${path}`, async () => {
    const stub = stubFetch(() => Response.json({ id: "resp_abc", status: "queued" }));
    try {
      const body = { model: "gpt-6.1-sol", input: "سلام", reasoning: { effort: "low" } };
      const res = await handleRequest(
        post(path, body, { "x-proxy-secret": SECRET }),
        env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST }),
      );
      assertEquals(res.status, 200);
      assertEquals(stub.captured[0].url, `https://api.openai.com${path}`);
      assertEquals(await new Response(stub.captured[0].init.body).json(), body);
    } finally {
      stub.restore();
    }
  });
}

Deno.test("the default header timeout is 120s", () => {
  assertEquals(DEFAULT_TIMEOUT_MS, 120000);
});

Deno.test("a background create on gpt-5 passes a gpt-5* allowlist", async () => {
  const stub = stubFetch(() => Response.json({ id: "resp_abc", status: "queued" }));
  try {
    const res = await handleRequest(
      post("/v1/responses", { model: "gpt-5", background: true, store: true }, {
        "x-proxy-secret": SECRET,
      }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST }),
    );
    assertEquals(res.status, 200);
    assertEquals((await res.json()).status, "queued");
    assertEquals(stub.captured.length, 1);
    assertEquals(stub.captured[0].url, "https://api.openai.com/v1/responses");
    assertEquals(stub.captured[0].init.method, "POST");
  } finally {
    stub.restore();
  }
});

Deno.test("a body-less poll GET /v1/responses/{id} is forwarded under an allowlist", async () => {
  const stub = stubFetch(() => Response.json({ id: "resp_abc", status: "in_progress" }));
  try {
    const res = await handleRequest(
      new Request("https://ai.bookora.net/v1/responses/resp_abc", {
        headers: { authorization: KEY, "x-proxy-secret": SECRET, accept: "application/json" },
      }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST }),
    );
    assertEquals(res.status, 200);
    assertEquals(stub.captured.length, 1);
    assertEquals(stub.captured[0].url, "https://api.openai.com/v1/responses/resp_abc");
    assertEquals(stub.captured[0].init.method, "GET");
    assertEquals(stub.captured[0].init.body, undefined);
    const headers = stub.captured[0].init.headers as Headers;
    assertEquals(headers.get("authorization"), KEY);
    assertEquals(headers.get("x-proxy-secret"), null);
  } finally {
    stub.restore();
  }
});

Deno.test("an empty-body cancel POST is forwarded under an allowlist", async () => {
  const stub = stubFetch(() => Response.json({ id: "resp_abc", status: "cancelled" }));
  try {
    const res = await handleRequest(
      new Request("https://ai.bookora.net/v1/responses/resp_abc/cancel", {
        method: "POST",
        headers: { authorization: KEY, "x-proxy-secret": SECRET, accept: "application/json" },
      }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST }),
    );
    assertEquals(res.status, 200);
    assertEquals(stub.captured.length, 1);
    assertEquals(stub.captured[0].url, "https://api.openai.com/v1/responses/resp_abc/cancel");
    assertEquals(stub.captured[0].init.method, "POST");
  } finally {
    stub.restore();
  }
});

Deno.test("gpt-4.1-mini is refused by a gpt-5*,gpt-4.1 allowlist", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      post("/v1/responses", { model: "gpt-4.1-mini", background: true }, {
        "x-proxy-secret": SECRET,
      }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST }),
    );
    assertEquals(res.status, 403);
    assertEquals((await res.json()).error.code, "model_not_allowed");
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

// --- «ثبت اطلاعات از روی عکس»: vision reads with delete-after-read -----------
//
// The photo import sends a photographed page as `input_image` data URLs in a
// background Responses call on `gpt-5-mini`, keeps the body under 1.9 MB (the
// default cap is 2 MiB), and deletes the stored response after reading it. No
// relay change is needed for any of it; these pin that it stays that way.

/** A Responses body carrying data-URL images, padded to exactly `bytes`. */
function visionBody(bytes: number): string {
  const shell = {
    model: "gpt-5-mini",
    instructions: "transcribe",
    background: true,
    store: true,
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "A clinic patient list." },
          { type: "input_image", image_url: "data:image/jpeg;base64,", detail: "low" },
          { type: "input_image", image_url: "data:image/jpeg;base64,", detail: "high" },
        ],
      },
    ],
  };
  const pad = Math.max(0, bytes - JSON.stringify(shell).length);
  shell.input[0].content[1].image_url += "A".repeat(Math.floor(pad / 2));
  shell.input[0].content[2].image_url += "A".repeat(pad - Math.floor(pad / 2));
  const text = JSON.stringify(shell);
  assertEquals(text.length, bytes);
  return text;
}

function rawPost(path: string, text: string) {
  return new Request(`https://ai.bookora.net${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: KEY,
      "x-proxy-secret": SECRET,
      "content-length": String(text.length),
    },
    body: text,
  });
}

Deno.test("DELETE /v1/responses/{id} is forwarded under a gpt-5*,gpt-4.1 allowlist with no body", async () => {
  const stub = stubFetch(() =>
    Response.json({ id: "resp_abc", object: "response", deleted: true })
  );
  try {
    const res = await handleRequest(
      new Request("https://ai.bookora.net/v1/responses/resp_abc", {
        method: "DELETE",
        headers: { authorization: KEY, "x-proxy-secret": SECRET, accept: "application/json" },
      }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST }),
    );
    assertEquals(res.status, 200);
    assertEquals((await res.json()).deleted, true);
    assertEquals(stub.captured.length, 1);
    assertEquals(stub.captured[0].url, "https://api.openai.com/v1/responses/resp_abc");
    assertEquals(stub.captured[0].init.method, "DELETE");
    assertEquals(stub.captured[0].init.body, undefined);
    const headers = stub.captured[0].init.headers as Headers;
    assertEquals(headers.get("authorization"), KEY);
    assertEquals(headers.get("x-proxy-secret"), null);
  } finally {
    stub.restore();
  }
});

Deno.test("a ~1.9 MB gpt-5-mini body with input_image data URLs passes the default cap and allowlist", async () => {
  const stub = stubFetch(() => Response.json({ id: "resp_img", status: "queued" }));
  try {
    const res = await handleRequest(
      rawPost("/v1/responses", visionBody(1_900_000)),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST }),
    );
    assertEquals(res.status, 200);
    assertEquals(stub.captured.length, 1);
    const forwarded = stub.captured[0].init.body;
    const size = typeof forwarded === "string"
      ? forwarded.length
      : new Uint8Array(forwarded as ArrayBuffer).byteLength;
    assertEquals(size, 1_900_000);
  } finally {
    stub.restore();
  }
});

Deno.test("the same body past 2 097 152 bytes is 413 payload_too_large, never sent upstream", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      rawPost("/v1/responses", visionBody(2_097_153)),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST }),
    );
    assertEquals(res.status, 413);
    assertEquals((await res.json()).error.code, "payload_too_large");
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

// --- telegram --------------------------------------------------------------

Deno.test("resolveTelegramPath only admits the allowlisted Bot API methods", () => {
  assertEquals(
    resolveTelegramPath("/telegram/bot123:AbC-_9/sendPhoto"),
    "/bot123:AbC-_9/sendPhoto",
  );
  assertEquals(resolveTelegramPath("/telegram/bot123:AbC/sendMessage"), "/bot123:AbC/sendMessage");
  assertEquals(resolveTelegramPath("/telegram/bot123:AbC/deleteMessage"), null);
  assertEquals(resolveTelegramPath("/telegram/bot1:A/sendPoll"), "/bot1:A/sendPoll");
  assertEquals(
    resolveTelegramPath("/telegram/bot1:A/editMessageReplyMarkup"),
    "/bot1:A/editMessageReplyMarkup",
  );
  assertEquals(resolveTelegramPath("/telegram/bot123:AbC/sendPhoto/extra"), null);
  assertEquals(resolveTelegramPath("/telegram/../v1/responses"), null);
  assertEquals(resolveTelegramPath("/telegram/notabot/sendMessage"), null);
});

Deno.test("telegram route needs the proxy secret and forwards to api.telegram.org", async () => {
  const stub = stubFetch(okJson);
  try {
    const refused = await handleRequest(
      post("/telegram/bot123:AbC/sendMessage", { chat_id: "@c", text: "hi" }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(refused.status, 403);
    assertEquals(stub.captured.length, 0);

    const blocked = await handleRequest(
      post("/telegram/bot123:AbC/deleteMessage", {}, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(blocked.status, 404);
    assertEquals(stub.captured.length, 0);

    const ok = await handleRequest(
      post("/telegram/bot123:AbC/sendMessage", { chat_id: "@c", text: "hi" }, {
        "x-proxy-secret": SECRET,
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(ok.status, 200);
    assertEquals(stub.captured.length, 1);
    assertEquals(stub.captured[0].url, "https://api.telegram.org/bot123:AbC/sendMessage");
  } finally {
    stub.restore();
  }
});

Deno.test("telegram route does not apply the OpenAI model allowlist", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      post("/telegram/bot123:AbC/sendMessage", { chat_id: "@c", text: "hi", model: "x" }, {
        "x-proxy-secret": SECRET,
      }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: "gpt-5*" }),
    );
    assertEquals(res.status, 200);
  } finally {
    stub.restore();
  }
});

// --- source fetch ----------------------------------------------------------

Deno.test("isFetchTargetAllowed admits public https only", () => {
  assert(isFetchTargetAllowed("https://www.allure.com/feed/rss", undefined));
  assertEquals(isFetchTargetAllowed("http://www.allure.com/", undefined), null);
  assertEquals(isFetchTargetAllowed("https://127.0.0.1/", undefined), null);
  assertEquals(isFetchTargetAllowed("https://[::1]/", undefined), null);
  assertEquals(isFetchTargetAllowed("https://localhost/x", undefined), null);
  assertEquals(isFetchTargetAllowed("https://u:p@www.allure.com/", undefined), null);
  assertEquals(isFetchTargetAllowed("not a url", undefined), null);
  assertEquals(isFetchTargetAllowed(null, undefined), null);
});

Deno.test("isFetchTargetAllowed honours FETCH_ALLOWED_HOSTS with wildcards", () => {
  const allow = "*.healthline.com, www.allure.com";
  assert(isFetchTargetAllowed("https://www.healthline.com/rss", allow));
  assert(isFetchTargetAllowed("https://healthline.com/rss", allow));
  assert(isFetchTargetAllowed("https://www.allure.com/x", allow));
  assertEquals(isFetchTargetAllowed("https://evil.com/", allow), null);
  assertEquals(isFetchTargetAllowed("https://notallure.com/", allow), null);
});

Deno.test("/fetch needs the secret, refuses POST and bad URLs, and passes the body through", async () => {
  const stub = stubFetch(() =>
    new Response("<rss/>", { headers: { "content-type": "application/rss+xml" } })
  );
  try {
    const q = "/fetch?url=" + encodeURIComponent("https://www.allure.com/feed/rss");
    const noSecret = await handleRequest(
      new Request("https://p.example" + q),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(noSecret.status, 403);

    const post = await handleRequest(
      new Request("https://p.example" + q, {
        method: "POST",
        headers: { "x-proxy-secret": SECRET },
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(post.status, 405);

    const bad = await handleRequest(
      new Request("https://p.example/fetch?url=http%3A%2F%2Fx.com", {
        headers: { "x-proxy-secret": SECRET },
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(bad.status, 400);
    assertEquals(stub.captured.length, 0);

    const ok = await handleRequest(
      new Request("https://p.example" + q, { headers: { "x-proxy-secret": SECRET } }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(ok.status, 200);
    assertEquals(await ok.text(), "<rss/>");
    assertEquals(ok.headers.get("content-type"), "application/rss+xml");
    assertEquals(stub.captured[0].url, "https://www.allure.com/feed/rss");
  } finally {
    stub.restore();
  }
});

// --- realtime WebSocket relay ------------------------------------------------

class FakeSocket extends EventTarget implements RelaySocket {
  readyState = 0;
  sent: unknown[] = [];
  closedWith: [number | undefined, string | undefined] | null = null;
  send(data: unknown) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closedWith = [code, reason];
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  receive(data: string) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  remoteClose(code: number, reason = "") {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

function fakeRealtime() {
  const client = new FakeSocket();
  const upstream = new FakeSocket();
  const calls: { url: string; protocols: string[] }[] = [];
  const deps: RealtimeDeps = {
    upgrade: () => ({ socket: client, response: new Response(null, { status: 200 }) }),
    connect: (url, protocols) => {
      calls.push({ url, protocols });
      return upstream;
    },
  };
  return { client, upstream, calls, deps };
}

function wsRequest(path: string, headers: Record<string, string> = {}) {
  return new Request(`https://p.example${path}`, {
    headers: { upgrade: "websocket", "x-proxy-secret": SECRET, authorization: KEY, ...headers },
  });
}

Deno.test("bearerKey extracts the bare key", () => {
  assertEquals(bearerKey("Bearer sk-abc"), "sk-abc");
  assertEquals(bearerKey("bearer sk-abc"), "sk-abc");
  assertEquals(bearerKey("sk-abc"), null);
  assertEquals(bearerKey(null), null);
});

Deno.test("realtime refuses a non-upgrade, a missing key, a missing or disallowed model", async () => {
  const fake = fakeRealtime();
  const vars = env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: "gpt-realtime*" });
  const plain = await handleRequest(
    new Request("https://p.example/v1/realtime?model=gpt-realtime", {
      headers: { "x-proxy-secret": SECRET, authorization: KEY },
    }),
    vars,
    fake.deps,
  );
  assertEquals(plain.status, 426);
  const noKey = await handleRequest(
    wsRequest("/v1/realtime?model=gpt-realtime", { authorization: "" }),
    vars,
    fake.deps,
  );
  assertEquals(noKey.status, 401);
  const noModel = await handleRequest(wsRequest("/v1/realtime"), vars, fake.deps);
  assertEquals(noModel.status, 400);
  const denied = await handleRequest(wsRequest("/v1/realtime?model=gpt-4.1"), vars, fake.deps);
  assertEquals(denied.status, 403);
  const noSecret = await handleRequest(
    wsRequest("/v1/realtime?model=gpt-realtime", { "x-proxy-secret": "wrong" }),
    vars,
    fake.deps,
  );
  assertEquals(noSecret.status, 403);
  assertEquals(fake.calls.length, 0);
});

Deno.test("realtime authenticates upstream by subprotocol and relays frames both ways", async () => {
  const fake = fakeRealtime();
  const res = await handleRequest(
    wsRequest("/v1/realtime?model=gpt-realtime"),
    env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: "gpt-realtime*" }),
    fake.deps,
  );
  assertEquals(res.status, 200);
  assertEquals(fake.calls[0].url, "wss://api.openai.com/v1/realtime?model=gpt-realtime");
  assertEquals(fake.calls[0].protocols, ["realtime", "openai-insecure-api-key.sk-test-key"]);

  // A frame sent before upstream opens is held, then flushed in order.
  fake.client.readyState = 1;
  fake.client.receive('{"type":"session.update"}');
  assertEquals(fake.upstream.sent.length, 0);
  fake.upstream.open();
  fake.client.receive('{"type":"input_audio_buffer.append"}');
  assertEquals(fake.upstream.sent, [
    '{"type":"session.update"}',
    '{"type":"input_audio_buffer.append"}',
  ]);
  fake.upstream.receive('{"type":"response.output_audio.delta"}');
  assertEquals(fake.client.sent, ['{"type":"response.output_audio.delta"}']);

  // Upstream hanging up closes the client with the same code.
  fake.upstream.remoteClose(1000, "done");
  assertEquals(fake.client.closedWith, [1000, "done"]);
});

Deno.test("realtime never forwards a reserved close code", async () => {
  const fake = fakeRealtime();
  await handleRequest(
    wsRequest("/v1/realtime?model=gpt-realtime"),
    env({ PROXY_SECRET: SECRET }),
    fake.deps,
  );
  fake.client.readyState = 1;
  fake.upstream.open();
  fake.client.remoteClose(1006);
  assertEquals(fake.upstream.closedWith?.[0], 1011);
});

function multipart(fields: [string, string, boolean?][], boundary = "xBOUNDARYx", quoted = false) {
  const body = fields
    .map(([name, value, file]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${
        file ? '; filename="a.webm"' : ""
      }\r\n\r\n${value}\r\n`
    )
    .join("") + `--${boundary}--\r\n`;
  return { body, type: `multipart/form-data; boundary=${quoted ? `"${boundary}"` : boundary}` };
}

Deno.test("extractModel reads the model part of a multipart body", () => {
  const enc = new TextEncoder();
  for (const quoted of [false, true]) {
    const { body, type } = multipart(
      [["file", "AUDIO", true], ["model", "gpt-4o-transcribe"]],
      "b-1",
      quoted,
    );
    assertEquals(extractModel(enc.encode(body), type), "gpt-4o-transcribe");
  }
  const none = multipart([["file", "AUDIO", true], ["language", "fa"]]);
  assertEquals(extractModel(enc.encode(none.body), none.type), null);
  const twice = multipart([["model", "gpt-4o-transcribe"], ["model", "gpt-9-secret"]]);
  assertEquals(extractModel(enc.encode(twice.body), twice.type), null);
});

Deno.test("the model allowlist applies to multipart bodies and forwards them untouched", async () => {
  const vars = env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: "gpt-4o-transcribe" });
  const send = (fields: [string, string, boolean?][]) => {
    const { body, type } = multipart(fields);
    return new Request("https://ai.bookora.net/v1/audio/transcriptions", {
      method: "POST",
      headers: { "content-type": type, authorization: KEY, "x-proxy-secret": SECRET },
      body,
    });
  };
  const stub = stubFetch(okJson);
  try {
    const ok = await handleRequest(
      send([["file", "AUDIO", true], ["model", "gpt-4o-transcribe"]]),
      vars,
    );
    assertEquals(ok.status, 200);
    assertEquals(stub.captured.length, 1);
    assertEquals(
      new TextDecoder().decode(stub.captured[0].init.body as Uint8Array),
      multipart([["file", "AUDIO", true], ["model", "gpt-4o-transcribe"]]).body,
    );
    const bad = await handleRequest(
      send([["file", "AUDIO", true], ["model", "gpt-9-secret"]]),
      vars,
    );
    assertEquals(bad.status, 403);
    const missing = await handleRequest(send([["file", "AUDIO", true]]), vars);
    assertEquals(missing.status, 403);
    assertEquals(stub.captured.length, 1);
  } finally {
    stub.restore();
  }
});

Deno.test("extractModel resists multipart parsing tricks (fail closed on ambiguity)", () => {
  const T = "multipart/form-data; boundary=B";
  const x = (s: string) => extractModel(new TextEncoder().encode(s), T);
  const part = (hdr: string, val: string) => `--B\r\n${hdr}\r\n\r\n${val}\r\n`;
  const end = "--B--\r\n";
  const cd = (n: string) => `Content-Disposition: form-data; ${n}`;
  for (
    const n of [
      'name="model"',
      "name=model",
      'name = "model"',
      "NAME=model",
      "name*=utf-8''model",
      'name="MODEL"',
    ]
  ) {
    assertEquals(x(part(cd(n), "gpt-4o-transcribe") + end)?.toLowerCase(), "gpt-4o-transcribe", n);
  }
  const fake = '\r\nxx--B\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-4o-transcribe';
  assertEquals(
    x(
      part(cd('name="file"; filename="a"'), "AUDIO" + fake) +
        part(cd("name=model"), "gpt-9-secret") + end,
    ),
    "gpt-9-secret",
  );
  assertEquals(
    x(part(cd("name=model"), "gpt-9-secret") + end + part(cd('name="model"'), "gpt-4o-transcribe")),
    "gpt-9-secret",
  );
  assertEquals(
    x(part(cd('name="model"'), "gpt-4o-transcribe") + part(cd("name=model"), "gpt-9-secret") + end),
    null,
  );
  assertEquals(x(part(cd('name="model"; name="file"'), "gpt-4o-transcribe") + end), null);
  assertEquals(x(part(cd('name="model"') + "\r\n ;x=1", "gpt-4o-transcribe") + end), null);
  assertEquals(x(part(cd('name="model"'), "gpt-4o-transcribe")), null);
  assertEquals(
    x('--B\nContent-Disposition: form-data; name="model"\n\ngpt-4o-transcribe\n--B--\n'),
    null,
  );
});

Deno.test("multipart header scanning is linear on a pathological header line", () => {
  const T = "multipart/form-data; boundary=B";
  const evil = "content-disposition:;".repeat(50_000);
  const t0 = performance.now();
  assertEquals(
    extractModel(new TextEncoder().encode(`--B\r\n${evil}\r\n\r\nx\r\n--B--\r\n`), T),
    null,
  );
  if (performance.now() - t0 >= 200) throw new Error("too slow");
});

// --- zernio ----------------------------------------------------------------

function zernio(
  method: string,
  path: string,
  init: { headers?: Record<string, string>; body?: BodyInit } = {},
) {
  return new Request(`https://ai.bookora.net${path}`, {
    method,
    headers: { authorization: "Bearer zk-test", ...(init.headers ?? {}) },
    body: init.body,
  });
}

Deno.test("resolveZernioPath admits only allowlisted method+path pairs", () => {
  assertEquals(
    resolveZernioPath("GET", "/zernio/api/v1/inbox/conversations"),
    "/api/v1/inbox/conversations",
  );
  assertEquals(
    resolveZernioPath("POST", "/zernio/api/v1/inbox/conversations/c_1/messages"),
    "/api/v1/inbox/conversations/c_1/messages",
  );
  assertEquals(
    resolveZernioPath("GET", "/zernio/api/v1/inbox/conversations/c_1/messages/m_1/attachments/0"),
    "/api/v1/inbox/conversations/c_1/messages/m_1/attachments/0",
  );
  assertEquals(resolveZernioPath("DELETE", "/zernio/api/v1/inbox/conversations"), null);
  assertEquals(resolveZernioPath("GET", "/zernio/api/v1/users"), null);
  assertEquals(resolveZernioPath("GET", "/zernio/api/v1/inbox/../profiles"), null);
  assertEquals(resolveZernioPath("GET", "/zernio/api/v1/inbox/conversations%2F..%2Fx"), null);
  assertEquals(resolveZernioPath("GET", "/zernio/v1/profiles"), null);
});

Deno.test("resolveZernioPath covers every call the backend makes: DMs, publishing and analytics, and nothing else", () => {
  const ok: Array<[string, string]> = [
    ["GET", "/profiles"],
    ["POST", "/profiles"],
    ["GET", "/connect/instagram"],
    ["GET", "/accounts"],
    ["DELETE", "/accounts/6b00ab1c8e219b00fcaf6371"],
    ["GET", "/inbox/conversations/17841400000000001/messages"],
    ["POST", "/inbox/comments/17900000000000001"],
    ["POST", "/inbox/comments/17900000000000001/17800000000000001/private-reply"],
    ["GET", "/webhooks/settings"],
    ["POST", "/webhooks/settings"],
    ["PUT", "/webhooks/settings"],
    ["DELETE", "/webhooks/settings"],
    ["GET", "/content-retention"],
    ["PUT", "/content-retention"],
    ["POST", "/posts"],
    ["GET", "/posts"],
    ["GET", "/posts/6b00ab1c8e219b00fcaf6371"],
    ["POST", "/media/presign"],
    ["GET", "/accounts/6b00ab1c8e219b00fcaf6371/instagram/publishing-limit"],
    ["GET", "/analytics"],
    ["GET", "/accounts/6b00ab1c8e219b00fcaf6371/instagram/stories/17900000000000001/insights"],
    ["GET", "/analytics/instagram/account-insights"],
    ["GET", "/analytics/instagram/demographics"],
    ["GET", "/analytics/instagram/follower-history"],
  ];
  for (const [method, path] of ok) {
    assertEquals(resolveZernioPath(method, `/zernio/api/v1${path}`), `/api/v1${path}`, path);
  }
  const refused: Array<[string, string]> = [
    ["DELETE", "/posts/p1"],
    ["PUT", "/posts/p1"],
    ["POST", "/posts/p1"],
    ["POST", "/media"],
    ["GET", "/media/presign"],
    ["POST", "/analytics"],
    ["GET", "/accounts/a1/instagram/anything-else"],
    ["POST", "/accounts/a1/instagram/publishing-limit"],
    ["GET", "/analytics/instagram/other"],
    ["DELETE", "/profiles"],
    ["PUT", "/accounts/a1"],
    ["DELETE", "/inbox/comments/p1"],
    ["POST", "/connect/instagram"],
    ["GET", "/inbox/conversations/a/b/messages"],
    ["GET", "/inbox/conversations/c/messages/m/attachments/100"],
    ["GET", "/inbox/conversations/%2e%2e/messages"],
    ["GET", "/inbox/conversations//messages"],
  ];
  for (const [method, path] of refused) {
    assertEquals(resolveZernioPath(method, `/zernio/api/v1${path}`), null, `${method} ${path}`);
  }
  // A long Instagram message id (base64, maybe padded) is one valid segment.
  const mid = "aWdfZAG1" + "x".repeat(150) + "%3D%3D";
  assertEquals(
    resolveZernioPath("GET", `/zernio/api/v1/inbox/conversations/c/messages/${mid}/attachments/1`),
    `/api/v1/inbox/conversations/c/messages/${mid}/attachments/1`,
  );
  assert(ZERNIO_PATHS.length > 0);
});

Deno.test("zernio route needs the proxy secret", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      zernio("GET", "/zernio/api/v1/inbox/conversations"),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 403);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("zernio route forwards only authorization, content-type and idempotency-key", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      zernio("POST", "/zernio/api/v1/inbox/conversations/c1/messages?accountId=a&limit=100", {
        headers: {
          "x-proxy-secret": SECRET,
          "content-type": "application/json",
          "idempotency-key": "staff-1",
          cookie: "sid=1",
          "x-forwarded-for": "1.2.3.4",
          "user-agent": "bookora",
        },
        body: JSON.stringify({ accountId: "a", message: "hi" }),
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 200);
    assertEquals(stub.captured.length, 1);
    assertEquals(
      stub.captured[0].url,
      "https://zernio.com/api/v1/inbox/conversations/c1/messages?accountId=a&limit=100",
    );
    const sent = new Headers(stub.captured[0].init.headers);
    assertEquals([...sent.keys()].sort(), ["authorization", "content-type", "idempotency-key"]);
    assertEquals(sent.get("authorization"), "Bearer zk-test");
    assertEquals(stub.captured[0].init.redirect, "manual");
  } finally {
    stub.restore();
  }
});

Deno.test("zernio route refuses a missing Authorization with 401", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      new Request("https://ai.bookora.net/zernio/api/v1/accounts", {
        headers: { "x-proxy-secret": SECRET },
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 401);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("zernio route refuses a path or method off the allowlist with 404", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      zernio("DELETE", "/zernio/api/v1/posts/p1", { headers: { "x-proxy-secret": SECRET } }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 404);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("zernio route caps the body at 2 MiB", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      zernio("POST", "/zernio/api/v1/inbox/conversations/c1/messages", {
        headers: { "x-proxy-secret": SECRET, "content-type": "application/json" },
        body: new Uint8Array(2_097_153),
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 413);
    assertEquals((await res.json()).error.code, "payload_too_large");
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("zernio route counts the bytes read, not only the declared length", async () => {
  const stub = stubFetch(okJson);
  try {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1_500_000));
        controller.enqueue(new Uint8Array(1_500_000));
        controller.close();
      },
    });
    const res = await handleRequest(
      new Request("https://ai.bookora.net/zernio/api/v1/inbox/conversations/c1/messages", {
        method: "POST",
        headers: { "x-proxy-secret": SECRET, authorization: "Bearer zk-test" },
        body: stream,
      }),
      env({ PROXY_SECRET: SECRET, ZERNIO_MAX_BODY_BYTES: "2097152" }),
    );
    assertEquals(res.status, 413);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("zernio route passes status, content-type and retry-after back", async () => {
  const stub = stubFetch(() =>
    new Response(JSON.stringify({ error: "Rate limit exceeded." }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "30", "set-cookie": "x=1" },
    })
  );
  try {
    const res = await handleRequest(
      zernio("GET", "/zernio/api/v1/inbox/conversations?accountId=a", {
        headers: { "x-proxy-secret": SECRET },
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 429);
    assertEquals(res.headers.get("retry-after"), "30");
    assertEquals(res.headers.get("content-type"), "application/json");
    assertEquals(res.headers.get("cache-control"), "no-store");
    assertEquals(res.headers.get("set-cookie"), null);
    assertEquals((await res.json()).error, "Rate limit exceeded.");
  } finally {
    stub.restore();
  }
});

Deno.test("zernio route does not apply the OpenAI model allowlist", async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      zernio("POST", "/zernio/api/v1/profiles", {
        headers: { "x-proxy-secret": SECRET, "content-type": "application/json" },
        body: JSON.stringify({ model: "x", name: "bookora-c1" }),
      }),
      env({ PROXY_SECRET: SECRET, ALLOWED_MODELS: "gpt-5*" }),
    );
    assertEquals(res.status, 200);
  } finally {
    stub.restore();
  }
});

Deno.test("zernio route passes a 3xx through without following it", async () => {
  const stub = stubFetch(() =>
    new Response(null, { status: 302, headers: { location: "https://lookaside.fbsbx.com/x" } })
  );
  try {
    const res = await handleRequest(
      zernio("GET", "/zernio/api/v1/inbox/conversations/c/messages/m/attachments/0?accountId=a", {
        headers: { "x-proxy-secret": SECRET },
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 302);
    assertEquals(res.headers.get("location"), "https://lookaside.fbsbx.com/x");
    assertEquals(stub.captured.length, 1);
  } finally {
    stub.restore();
  }
});

Deno.test("an unreachable zernio upstream becomes a 502", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error("connection refused"))) as typeof fetch;
  try {
    const res = await handleRequest(
      zernio("GET", "/zernio/api/v1/accounts", { headers: { "x-proxy-secret": SECRET } }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 502);
    assertEquals((await res.json()).error.code, "upstream_unreachable");
  } finally {
    globalThis.fetch = original;
  }
});

// --- web push --------------------------------------------------------------

function webPush(
  endpoint: string | null,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {},
) {
  const qs = endpoint === null ? "" : `?endpoint=${encodeURIComponent(endpoint)}`;
  const method = init.method ?? "POST";
  return new Request(`https://ai.bookora.net/webpush${qs}`, {
    method,
    headers: { "x-proxy-secret": SECRET, ...(init.headers ?? {}) },
    body: method === "GET" || method === "HEAD" ? undefined : init.body,
  });
}

const PUSH_HEADERS: Record<string, string> = {
  authorization: "vapid t=eyJ.x.y, k=BPub",
  "content-encoding": "aes128gcm",
  "content-type": "application/octet-stream",
  "crypto-key": "p256ecdsa=BPub",
  encryption: "salt=abc",
  ttl: "86400",
  urgency: "high",
  topic: "appt-abc",
};

Deno.test("WEBPUSH_HOSTS is exactly the three push services", () => {
  assertEquals(WEBPUSH_HOSTS, [
    "fcm.googleapis.com",
    "web.push.apple.com",
    "updates.push.services.mozilla.com",
  ]);
});

Deno.test("webPushTarget admits https on the three exact hosts only", () => {
  assertEquals(
    webPushTarget("https://fcm.googleapis.com/fcm/send/abc")?.href,
    "https://fcm.googleapis.com/fcm/send/abc",
  );
  assert(webPushTarget("https://web.push.apple.com/QK1"));
  assert(webPushTarget("https://updates.push.services.mozilla.com/wpush/v2/x"));
  for (
    const bad of [
      null,
      "",
      "not a url",
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:443/fcm/send/abc",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://user:pw@fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com.evil.com/x",
      "https://evil.fcm.googleapis.com/x",
      "https://zernio.com/api/v1/accounts",
      "https://FCM.googleapis.com/x",
    ]
  ) {
    assertEquals(webPushTarget(bad), null, String(bad));
  }
});

Deno.test("/webpush needs the proxy secret", async () => {
  const stub = stubFetch(() => new Response(null, { status: 201 }));
  try {
    const res = await handleRequest(
      new Request(
        `https://ai.bookora.net/webpush?endpoint=${
          encodeURIComponent("https://fcm.googleapis.com/x")
        }`,
        { method: "POST", body: "x" },
      ),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 403);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/webpush refuses a method other than POST", async () => {
  const stub = stubFetch(() => new Response(null, { status: 201 }));
  try {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await handleRequest(
        webPush("https://fcm.googleapis.com/x", { method, body: "x" }),
        env({ PROXY_SECRET: SECRET }),
      );
      assertEquals(res.status, 405, method);
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

for (
  const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://web.push.apple.com/QK1-x",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAA",
  ]
) {
  Deno.test(`/webpush forwards to ${new URL(endpoint).hostname} with only allow-listed headers`, async () => {
    const stub = stubFetch(() => new Response(null, { status: 201 }));
    const body = new Uint8Array([0, 1, 2, 250, 251, 252, 255, 10, 13]);
    try {
      const res = await handleRequest(
        webPush(endpoint, {
          headers: {
            ...PUSH_HEADERS,
            cookie: "session=1",
            "x-forwarded-for": "1.2.3.4",
            "x-extra": "nope",
          },
          body,
        }),
        env({ PROXY_SECRET: SECRET }),
      );
      assertEquals(res.status, 201);
      assertEquals(stub.captured.length, 1);
      const sent = stub.captured[0];
      assertEquals(sent.url, endpoint);
      assertEquals(sent.init.method, "POST");
      assertEquals(sent.init.redirect, "manual");
      assert(sent.init.signal);
      const headers = new Headers(sent.init.headers);
      for (const [name, value] of Object.entries(PUSH_HEADERS)) {
        assertEquals(headers.get(name), value, name);
      }
      for (const name of ["cookie", "x-forwarded-for", "x-extra", "x-proxy-secret"]) {
        assertEquals(headers.get(name), null, name);
      }
      assertEquals([...headers.keys()].sort(), Object.keys(PUSH_HEADERS).sort());
      assertEquals(new Uint8Array(sent.init.body as ArrayBuffer), body);
    } finally {
      stub.restore();
    }
  });
}

Deno.test("/webpush refuses a bad endpoint without calling upstream", async () => {
  const stub = stubFetch(() => new Response(null, { status: 201 }));
  try {
    for (
      const endpoint of [
        "http://fcm.googleapis.com/x",
        "https://fcm.googleapis.com:8443/x",
        "https://fcm.googleapis.com:443/x",
        "https://fcm.googleapis.com.evil.com/x",
        "https://zernio.com/api/v1/accounts",
        null,
      ]
    ) {
      const res = await handleRequest(
        webPush(endpoint, { headers: PUSH_HEADERS, body: "x" }),
        env({ PROXY_SECRET: SECRET }),
      );
      assertEquals(res.status, 400, String(endpoint));
      // The relay's own refusal carries no upstream marker.
      assertEquals(res.headers.get("x-webpush-upstream"), null);
      assertEquals((await res.json()).error.code, "invalid_endpoint");
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/webpush refuses a body over 8 KiB, declared or read", async () => {
  const stub = stubFetch(() => new Response(null, { status: 201 }));
  try {
    const big = new Uint8Array(9 * 1024);
    const declared = await handleRequest(
      webPush("https://fcm.googleapis.com/x", { headers: PUSH_HEADERS, body: big }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(declared.status, 413);
    // A stream has no declared length: the bytes read are what is judged.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(5 * 1024));
        c.enqueue(new Uint8Array(4 * 1024));
        c.close();
      },
    });
    const read = await handleRequest(
      webPush("https://fcm.googleapis.com/x", { headers: PUSH_HEADERS, body: stream }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(read.status, 413);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/webpush returns an upstream redirect instead of following it", async () => {
  const stub = stubFetch(() =>
    new Response(null, { status: 302, headers: { location: "https://evil.example/x" } })
  );
  try {
    const res = await handleRequest(
      webPush("https://fcm.googleapis.com/x", { headers: PUSH_HEADERS, body: "x" }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 302);
    assertEquals(res.headers.get("location"), null);
    assertEquals(stub.captured.length, 1);
  } finally {
    stub.restore();
  }
});

Deno.test("/webpush passes a 410 and a 429's retry-after through, body capped at 1 KiB", async () => {
  const gone = stubFetch(() => new Response("expired", { status: 410 }));
  try {
    const res = await handleRequest(
      webPush("https://web.push.apple.com/x", { headers: PUSH_HEADERS, body: "x" }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 410);
    // The marker tells the backend this status is the push service's own.
    assertEquals(res.headers.get("x-webpush-upstream"), "1");
    assertEquals(await res.text(), "expired");
  } finally {
    gone.restore();
  }
  const busy = stubFetch(() =>
    new Response("z".repeat(5000), { status: 429, headers: { "retry-after": "120" } })
  );
  try {
    const res = await handleRequest(
      webPush("https://fcm.googleapis.com/x", { headers: PUSH_HEADERS, body: "x" }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 429);
    assertEquals(res.headers.get("x-webpush-upstream"), "1");
    assertEquals(res.headers.get("retry-after"), "120");
    assertEquals((await res.arrayBuffer()).byteLength, 1024);
  } finally {
    busy.restore();
  }
});

Deno.test("an unreachable push service becomes a 502 that names no endpoint", async () => {
  const original = globalThis.fetch;
  const endpoint = "https://fcm.googleapis.com/fcm/send/secret-token-123";
  globalThis.fetch =
    (() => Promise.reject(new Error(`connect failed ${endpoint}`))) as typeof fetch;
  try {
    const res = await handleRequest(
      webPush(endpoint, { headers: PUSH_HEADERS, body: "x" }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 502);
    const text = await res.text();
    assertEquals(JSON.parse(text).error.code, "upstream_unreachable");
    assert(!text.includes("secret-token-123"));
  } finally {
    globalThis.fetch = original;
  }
});

// --- OPENAI_UPSTREAM (the Cloudflare build hands /v1/* to the Deno relay) ---

Deno.test("OPENAI_UPSTREAM forwards /v1/* to that relay with the proxy secret", async () => {
  const { captured, restore } = stubFetch(okJson);
  try {
    const res = await handleRequest(
      post("/v1/responses", { model: "gpt-4.1-mini", input: "hi" }, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET, OPENAI_UPSTREAM: "https://relay-b.example.net/" }),
    );
    assertEquals(res.status, 200);
    assertEquals(captured[0].url, "https://relay-b.example.net/v1/responses");
    const headers = captured[0].init.headers as Headers;
    assertEquals(headers.get("x-proxy-secret"), SECRET);
    assertEquals(headers.get("authorization"), KEY);
  } finally {
    restore();
  }
});

Deno.test("OPENAI_UPSTREAM_PROXY_SECRET wins over PROXY_SECRET for the next hop", async () => {
  const { captured, restore } = stubFetch(okJson);
  try {
    await handleRequest(
      post("/v1/responses", { model: "gpt-4.1-mini" }, { "x-proxy-secret": SECRET }),
      env({
        PROXY_SECRET: SECRET,
        OPENAI_UPSTREAM: "https://relay-b.example.net",
        OPENAI_UPSTREAM_PROXY_SECRET: "other-hop",
      }),
    );
    assertEquals((captured[0].init.headers as Headers).get("x-proxy-secret"), "other-hop");
  } finally {
    restore();
  }
});

Deno.test("without OPENAI_UPSTREAM no proxy secret is sent to OpenAI", async () => {
  const { captured, restore } = stubFetch(okJson);
  try {
    await handleRequest(
      post("/v1/responses", { model: "gpt-4.1-mini" }, { "x-proxy-secret": SECRET }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(captured[0].url, "https://api.openai.com/v1/responses");
    assertEquals((captured[0].init.headers as Headers).get("x-proxy-secret"), null);
  } finally {
    restore();
  }
});

Deno.test("a non-https OPENAI_UPSTREAM is refused and reported by /healthz", async () => {
  const { captured, restore } = stubFetch(okJson);
  try {
    const vars = { PROXY_SECRET: SECRET, OPENAI_UPSTREAM: "http://relay-b.example.net" };
    const res = await handleRequest(
      post("/v1/responses", { model: "gpt-4.1-mini" }, { "x-proxy-secret": SECRET }),
      env(vars),
    );
    assertEquals(res.status, 503);
    assertEquals(captured.length, 0);
    const health = await handleRequest(new Request("https://ai.bookora.net/healthz"), env(vars));
    assertEquals(health.status, 503);
    assertEquals((await health.json()).status, "misconfigured");
  } finally {
    restore();
  }
});

Deno.test("/healthz names the chained upstream", async () => {
  const res = await handleRequest(
    new Request("https://ai.bookora.net/healthz"),
    env({ PROXY_SECRET: SECRET, OPENAI_UPSTREAM: "https://relay-b.example.net" }),
  );
  assertEquals(await res.json(), { status: "ok", upstream: "https://relay-b.example.net" });
});

Deno.test("realtime is not chained through OPENAI_UPSTREAM", async () => {
  const req = new Request("https://ai.bookora.net/v1/realtime?model=gpt-realtime", {
    headers: { upgrade: "websocket", authorization: KEY, "x-proxy-secret": SECRET },
  });
  const res = await handleRequest(
    req,
    env({ PROXY_SECRET: SECRET, OPENAI_UPSTREAM: "https://relay-b.example.net" }),
  );
  assertEquals(res.status, 501);
});

// --- FCM (patient app push) ------------------------------------------------

const FCM_PROJECT = "bookora-app";
const FCM_ENV = { PROXY_SECRET: SECRET, FCM_PROJECT_ID: FCM_PROJECT };
const FCM_SEND_PATH = `/fcm/v1/projects/${FCM_PROJECT}/messages:send`;
const FCM_TOKEN_BODY =
  "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=a.b.c";
const FCM_ID = "a1B2_c-3d4E5f6G7h8I9jK"; // 22 characters
const FCM_OK = {
  message: {
    token: "device-token-123",
    notification: { title: "بوکورا", body: "یک یادآوری تازه داری" },
    android: { collapse_key: "bk-updates", notification: { channel_id: "updates_v1" } },
    data: { k: "p1", i: FCM_ID },
  },
};

function fcm(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit; secret?: boolean } =
    {},
) {
  const method = init.method ?? "POST";
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.secret !== false) headers["x-proxy-secret"] = SECRET;
  return new Request(`https://ai.bookora.net${path}`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : init.body,
  });
}

function fcmSend(json: unknown, headers: Record<string, string> = {}) {
  return fcm(FCM_SEND_PATH, {
    headers: { authorization: "Bearer ya29.token", "content-type": "application/json", ...headers },
    body: JSON.stringify(json),
  });
}

Deno.test("/fcm needs the proxy secret", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    for (const path of ["/fcm/token", FCM_SEND_PATH]) {
      const res = await handleRequest(
        fcm(path, { secret: false, body: FCM_TOKEN_BODY }),
        env(FCM_ENV),
      );
      assertEquals(res.status, 403, path);
      assertEquals((await res.json()).error.code, "invalid_proxy_secret");
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("FCM_PATHS is exactly the token and the send pair", () => {
  assertEquals(FCM_PATHS.map((p) => [p.method, p.pattern.source, p.upstream]), [
    ["POST", "^\\/fcm\\/token$", "token"],
    ["POST", "^\\/fcm\\/v1\\/projects\\/([a-z0-9-]{6,30})\\/messages:send$", "send"],
  ]);
});

Deno.test("resolveFcmTarget admits the two pairs of the pinned project only", () => {
  assertEquals(resolveFcmTarget("POST", "/fcm/token", "", FCM_PROJECT), {
    kind: "token",
    url: "https://oauth2.googleapis.com/token",
  });
  assertEquals(resolveFcmTarget("POST", FCM_SEND_PATH, "", FCM_PROJECT), {
    kind: "send",
    url: `https://fcm.googleapis.com/v1/projects/${FCM_PROJECT}/messages:send`,
  });
  const bad: Array<[string, string, string, string | undefined]> = [
    ["GET", "/fcm/token", "", FCM_PROJECT],
    ["post", "/fcm/token", "", FCM_PROJECT],
    ["POST", "/fcm/token", "?x=1", FCM_PROJECT],
    ["POST", "/fcm/token", "?", FCM_PROJECT],
    ["POST", "/fcm/token/", "", FCM_PROJECT],
    ["POST", FCM_SEND_PATH, "", undefined],
    ["POST", FCM_SEND_PATH, "", ""],
    ["POST", "/fcm/v1/projects/other-app/messages:send", "", FCM_PROJECT],
    ["POST", "/fcm/v1/projects/bookora-app/messages", "", FCM_PROJECT],
    ["POST", "/fcm/v1/projects/bookora-app/messages:send/..", "", FCM_PROJECT],
    ["POST", "/fcm/v1/projects/../projects/bookora-app/messages:send", "", FCM_PROJECT],
    ["POST", "/fcm/v1/projects/bookora-app%2Fx/messages:send", "", FCM_PROJECT],
    ["POST", "/fcm/v1/projects/BOOKORA-APP/messages:send", "", "BOOKORA-APP"],
  ];
  for (const [method, path, search, project] of bad) {
    assertEquals(
      resolveFcmTarget(method, path, search, project),
      null,
      `${method} ${path}${search}`,
    );
  }
});

Deno.test("isFcmTokenBody admits only a jwt-bearer grant with one assertion", () => {
  assert(isFcmTokenBody(FCM_TOKEN_BODY));
  assert(
    isFcmTokenBody(
      "assertion=eyJ.eyJ.sig_-x&grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer",
    ),
  );
  for (
    const bad of [
      "",
      "grant_type=refresh_token&refresh_token=x",
      `${FCM_TOKEN_BODY}&scope=x`,
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer",
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=a.b",
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=a..c",
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=a.b.c.d",
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=a.b%2B.c",
      `${FCM_TOKEN_BODY}&assertion=d.e.f`,
      JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: "a.b.c",
      }),
    ]
  ) {
    assertEquals(isFcmTokenBody(bad), false, bad);
  }
});

Deno.test("/fcm/token forwards only a jwt-bearer grant to oauth2.googleapis.com", async () => {
  const stub = stubFetch(() =>
    new Response(JSON.stringify({ access_token: "ya29.x", expires_in: 3599 }), {
      status: 200,
      headers: { "content-type": "application/json", "set-cookie": "a=1" },
    })
  );
  try {
    const res = await handleRequest(
      fcm("/fcm/token", {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: "Bearer should-not-travel",
          cookie: "s=1",
          "x-forwarded-for": "1.2.3.4",
        },
        body: FCM_TOKEN_BODY,
      }),
      env(FCM_ENV),
    );
    assertEquals(res.status, 200);
    assertEquals(stub.captured.length, 1);
    const sent = stub.captured[0];
    assertEquals(sent.url, "https://oauth2.googleapis.com/token");
    assertEquals(sent.init.method, "POST");
    assertEquals(sent.init.redirect, "manual");
    const headers = new Headers(sent.init.headers);
    assertEquals([...headers.keys()].sort(), ["content-type"]);
    assertEquals(sent.init.body, FCM_TOKEN_BODY);
    assertEquals(res.headers.get("x-fcm-upstream"), "1");
    assertEquals(res.headers.get("set-cookie"), null);
    assertEquals((await res.json()).access_token, "ya29.x");
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm/token refuses a refresh_token grant, a third param, a JSON body", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    for (
      const body of [
        "grant_type=refresh_token&refresh_token=x",
        `${FCM_TOKEN_BODY}&scope=x`,
        JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: "a.b.c",
        }),
      ]
    ) {
      const res = await handleRequest(
        fcm("/fcm/token", {
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
        }),
        env(FCM_ENV),
      );
      assertEquals(res.status, 400, body);
      assertEquals((await res.json()).error.code, "fcm_body_refused");
      assertEquals(res.headers.get("x-fcm-upstream"), null);
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm send goes to the pinned project only", async () => {
  const stub = stubFetch(() =>
    new Response(JSON.stringify({ name: "projects/bookora-app/messages/1" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
  try {
    const ok = await handleRequest(fcmSend(FCM_OK), env(FCM_ENV));
    assertEquals(ok.status, 200);
    assertEquals(stub.captured.length, 1);
    assertEquals(
      stub.captured[0].url,
      "https://fcm.googleapis.com/v1/projects/bookora-app/messages:send",
    );
    assertEquals(ok.headers.get("x-fcm-upstream"), "1");

    const other = await handleRequest(
      fcm("/fcm/v1/projects/other-app/messages:send", {
        headers: { authorization: "Bearer ya29.token", "content-type": "application/json" },
        body: JSON.stringify(FCM_OK),
      }),
      env(FCM_ENV),
    );
    assertEquals(other.status, 404);
    assertEquals((await other.json()).error.code, "unknown_path");
    assertEquals(stub.captured.length, 1);

    const unsets: Record<string, string>[] = [{ PROXY_SECRET: SECRET }, {
      PROXY_SECRET: SECRET,
      FCM_PROJECT_ID: " ",
    }];
    for (const unset of unsets) {
      const res = await handleRequest(fcmSend(FCM_OK), env(unset));
      assertEquals(res.status, 503);
      assertEquals((await res.json()).error.code, "fcm_not_configured");
      const token = await handleRequest(
        fcm("/fcm/token", { body: FCM_TOKEN_BODY }),
        env(unset),
      );
      assertEquals(token.status, 503);
    }
    assertEquals(stub.captured.length, 1);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm refuses GET, a query string, /fcm/v1/projects/x/messages, /fcm/v1/projects/x/messages:send/..", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    const cases: Array<[string, string]> = [
      ["GET", "/fcm/token"],
      ["GET", FCM_SEND_PATH],
      ["PUT", FCM_SEND_PATH],
      ["POST", "/fcm/token?x=1"],
      ["POST", `${FCM_SEND_PATH}?validate_only=true`],
      ["POST", "/fcm/v1/projects/bookora-app/messages"],
      ["POST", "/fcm/v1/projects/bookora-app/messages:send/.."],
      ["POST", "/fcm/v1/projects/bookora-app%2F..%2Fx/messages:send"],
      ["POST", "/fcm/v1/projects/bookora-app/messages:batchSend"],
      ["POST", "/fcm/send"],
      ["POST", "/fcm/"],
    ];
    for (const [method, path] of cases) {
      const res = await handleRequest(
        fcm(path, {
          method,
          headers: { authorization: "Bearer ya29.token", "content-type": "application/json" },
          body: JSON.stringify(FCM_OK),
        }),
        env(FCM_ENV),
      );
      assertEquals(res.status, 404, `${method} ${path}`);
      assertEquals((await res.json()).error.code, "unknown_path");
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm send needs Authorization and forwards only authorization + content-type", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    const missing = await handleRequest(
      fcm(FCM_SEND_PATH, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(FCM_OK),
      }),
      env(FCM_ENV),
    );
    assertEquals(missing.status, 401);
    assertEquals((await missing.json()).error.code, "missing_authorization");
    assertEquals(stub.captured.length, 0);

    const res = await handleRequest(
      fcmSend(FCM_OK, { cookie: "s=1", "x-forwarded-for": "1.2.3.4", "x-extra": "no" }),
      env(FCM_ENV),
    );
    assertEquals(res.status, 200);
    assertEquals(
      stub.captured[0].url,
      "https://fcm.googleapis.com/v1/projects/bookora-app/messages:send",
    );
    const headers = new Headers(stub.captured[0].init.headers);
    assertEquals([...headers.keys()].sort(), ["authorization", "content-type"]);
    assertEquals(headers.get("authorization"), "Bearer ya29.token");
    assertEquals(stub.captured[0].init.redirect, "manual");
    assertEquals(
      JSON.parse(stub.captured[0].init.body as string),
      FCM_OK,
    );
  } finally {
    stub.restore();
  }
});

Deno.test("isFcmMessageBody admits the closed shape only", () => {
  assert(isFcmMessageBody(FCM_OK));
  for (
    const bad of [
      null,
      "x",
      [],
      {},
      { message: null },
      { message: [] },
      { message: { ...FCM_OK.message, token: 1 } },
      { message: { ...FCM_OK.message, notification: { title: "a", body: "b", image: "u" } } },
      { message: { ...FCM_OK.message, notification: { title: 1 } } },
      { message: { ...FCM_OK.message, android: { ...FCM_OK.message.android, collapse_key: "x" } } },
      { message: { ...FCM_OK.message, android: { ...FCM_OK.message.android, priority: "high" } } },
      { message: { ...FCM_OK.message, android: { collapse_key: "bk-updates", notification: {} } } },
      {
        message: {
          ...FCM_OK.message,
          android: { collapse_key: "bk-updates", notification: { channel_id: "other" } },
        },
      },
      { message: { ...FCM_OK.message, data: { k: "p1" } } },
      { message: { ...FCM_OK.message, data: { k: "p9", i: FCM_ID } } },
      { message: { ...FCM_OK.message, data: { k: "p1", i: "" } } },
      { message: { ...FCM_OK.message, data: { k: "p1", i: "a1B2_c-3" } } },
      { message: { token: "t", data: { k: "c8", i: FCM_ID } } },
      { message: { ...FCM_OK.message, data: { k: "p1", i: "a".repeat(23) } } },
      { message: { ...FCM_OK.message, data: { k: "p1", i: "a b".padEnd(22, "x") } } },
      { message: { ...FCM_OK.message, data: { k: "p1", i: 5 } } },
      { message: { ...FCM_OK.message, apns: {} } },
      { message: { ...FCM_OK.message, webpush: {} } },
    ]
  ) {
    assertEquals(isFcmMessageBody(bad), false, JSON.stringify(bad));
  }
});

Deno.test("isFcmMessageBody admits the garden's h1 and h3 and refuses the retired h2", () => {
  const habits = (k: string) => ({
    message: {
      ...FCM_OK.message,
      android: { collapse_key: "bk-habits", notification: { channel_id: "moments_v1" } },
      data: { k, i: FCM_ID },
    },
  });
  assert(isFcmMessageBody(habits("h1")));
  assert(isFcmMessageBody(habits("h3")));
  assertEquals(isFcmMessageBody(habits("h2")), false);
});

Deno.test("isFcmMessageBody lets l1 alone name its Lunavia order", () => {
  const l1 = (data: Record<string, unknown>) => {
    const m = structuredClone(FCM_OK.message) as Record<string, unknown>;
    m.android = { collapse_key: "bk-bookora", notification: { channel_id: "bookora_v1" } };
    m.data = data;
    return { message: m };
  };
  const ok = { k: "l1", i: FCM_ID, type: "lunavia_purchase", orderNumber: "LV-100245" };
  assert(isFcmMessageBody(l1({ k: "l1", i: FCM_ID })));
  assert(isFcmMessageBody(l1(ok)));
  for (
    const bad of [
      { ...ok, type: "shelf" },
      { ...ok, orderNumber: "LV 1; x" },
      { ...ok, orderNumber: "" },
      { ...ok, orderNumber: 7 },
      { k: "l1", i: FCM_ID, type: "lunavia_purchase" },
      { k: "l1", i: FCM_ID, orderNumber: "LV-1" },
      { ...ok, extra: "x" },
      { ...ok, k: "j1" },
    ]
  ) {
    assertEquals(isFcmMessageBody(l1(bad)), false, JSON.stringify(bad));
  }
});

Deno.test("/fcm refuses a message with a key outside the closed list", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  const ok = FCM_OK;
  try {
    for (
      const bad of [
        { message: { ...ok.message, data: { k: "p1", i: FCM_ID, phase: "LUTEAL" } } },
        {
          message: {
            ...ok.message,
            android: {
              ...ok.message.android,
              notification: { channel_id: "updates_v1", tag: "t" },
            },
          },
        },
        { message: { ...ok.message, topic: "all" } },
        { message: ok.message, validate_only: true },
        { message: { ...ok.message, data: { k: "period", i: FCM_ID } } },
      ]
    ) {
      const res = await handleRequest(fcmSend(bad), env(FCM_ENV));
      assertEquals(res.status, 400, JSON.stringify(bad));
      assertEquals((await res.json()).error.code, "fcm_body_refused");
    }
    const notJson = await handleRequest(
      fcm(FCM_SEND_PATH, {
        headers: { authorization: "Bearer ya29.token", "content-type": "application/json" },
        body: "{not json",
      }),
      env(FCM_ENV),
    );
    assertEquals(notJson.status, 400);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm passes a 404 UNREGISTERED and a 429's retry-after through, marked upstream", async () => {
  const unregistered = JSON.stringify({
    error: { code: 404, status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] },
  });
  const gone = stubFetch(() =>
    new Response(unregistered, { status: 404, headers: { "content-type": "application/json" } })
  );
  try {
    const res = await handleRequest(fcmSend(FCM_OK), env(FCM_ENV));
    assertEquals(res.status, 404);
    assertEquals(res.headers.get("x-fcm-upstream"), "1");
    assertEquals(res.headers.get("content-type"), "application/json");
    assertEquals(await res.text(), unregistered);
  } finally {
    gone.restore();
  }
  const busy = stubFetch(() =>
    new Response("{}", { status: 429, headers: { "retry-after": "30", "x-other": "no" } })
  );
  try {
    const res = await handleRequest(fcmSend(FCM_OK), env(FCM_ENV));
    assertEquals(res.status, 429);
    assertEquals(res.headers.get("x-fcm-upstream"), "1");
    assertEquals(res.headers.get("retry-after"), "30");
    assertEquals(res.headers.get("x-other"), null);
  } finally {
    busy.restore();
  }
});

Deno.test("/fcm refuses a body over 4 KiB, declared or read", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    const big = JSON.stringify({ message: { token: "t".repeat(5000) } });
    const declared = await handleRequest(fcmSend(JSON.parse(big)), env(FCM_ENV));
    assertEquals(declared.status, 413);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(3 * 1024));
        c.enqueue(new Uint8Array(2 * 1024));
        c.close();
      },
    });
    const read = await handleRequest(
      fcm("/fcm/token", { body: stream }),
      env(FCM_ENV),
    );
    assertEquals(read.status, 413);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm returns an upstream redirect instead of following it", async () => {
  const stub = stubFetch(() =>
    new Response(null, { status: 302, headers: { location: "https://evil.example/x" } })
  );
  try {
    const res = await handleRequest(fcmSend(FCM_OK), env(FCM_ENV));
    assertEquals(res.status, 302);
    assertEquals(res.headers.get("location"), null);
    assertEquals(res.headers.get("x-fcm-upstream"), "1");
    assertEquals(stub.captured.length, 1);
    assertEquals(stub.captured[0].init.redirect, "manual");
  } finally {
    stub.restore();
  }
});

Deno.test("an unreachable FCM host becomes a 502 without the upstream marker", async () => {
  const original = globalThis.fetch;
  globalThis.fetch =
    (() => Promise.reject(new Error("connect failed device-token-123"))) as typeof fetch;
  try {
    const res = await handleRequest(fcmSend(FCM_OK), env(FCM_ENV));
    assertEquals(res.status, 502);
    assertEquals(res.headers.get("x-fcm-upstream"), null);
    const text = await res.text();
    assert(!text.includes("device-token-123"));
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("/fcm case and slash variants are refused, never sent to OpenAI", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    for (
      const path of [
        `/${FCM_SEND_PATH}`,
        "/FCM/v1/projects/bookora-app/messages:send",
        "/FCM/token",
        "/Fcm/token",
        "/x/fcm/v1/projects/bookora-app/messages:send",
        "/fcm",
      ]
    ) {
      const res = await handleRequest(
        fcm(path, {
          headers: { authorization: "Bearer ya29.token", "content-type": "application/json" },
          body: JSON.stringify(FCM_OK),
        }),
        env(FCM_ENV),
      );
      assertEquals(res.status, 404, path);
      assertEquals((await res.json()).error.code, "unknown_path");
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm forwards the checked shape, not the raw bytes (duplicate keys)", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    const m = FCM_OK.message;
    const tail = `"notification":${JSON.stringify(m.notification)},"android":${
      JSON.stringify(m.android)
    }`;
    const bad = `"data":{"k":"p1","i":"${FCM_ID}","phase":"L"}`;
    const good = `"data":{"k":"p1","i":"${FCM_ID}"}`;
    const smuggled = `{"message":{"token":"t",${tail},${bad},${good}}}`;
    const res = await handleRequest(
      fcm(FCM_SEND_PATH, {
        headers: { authorization: "Bearer ya29.token", "content-type": "application/json" },
        body: smuggled,
      }),
      env(FCM_ENV),
    );
    assertEquals(res.status, 200);
    assertEquals(
      stub.captured[0].init.body,
      `{"message":{"token":"t",${tail},${good}}}`,
    );
    const reversed = `{"message":{"token":"t",${tail},${good},${bad}}}`;
    const refused = await handleRequest(
      fcm(FCM_SEND_PATH, {
        headers: { authorization: "Bearer ya29.token", "content-type": "application/json" },
        body: reversed,
      }),
      env(FCM_ENV),
    );
    assertEquals(refused.status, 400);
    const token = await handleRequest(
      fcm("/fcm/token", {
        body: "assertion=a.b.c&grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer",
      }),
      env(FCM_ENV),
    );
    assertEquals(token.status, 200);
    assertEquals(stub.captured[1].init.body, FCM_TOKEN_BODY);
    assertEquals(stub.captured.length, 2);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm refuses a declared content-length over 4 KiB with a small body", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    const res = await handleRequest(
      fcmSend(FCM_OK, { "content-length": "5000" }),
      env(FCM_ENV),
    );
    assertEquals(res.status, 413);
    assertEquals((await res.json()).error.code, "payload_too_large");
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

// --- FCM v2: every app push category -----------------------------------------

import {
  FCM_APP_PUSH_CODES,
  FCM_BODY_MAX,
  FCM_CHANNELS,
  FCM_CODE_AUDIENCES,
  FCM_COLLAPSE_KEYS,
  FCM_TITLE_MAX,
} from "./main.ts";

function withShape(code: string, channel: string, collapse: string) {
  return {
    message: {
      token: "device-token-123",
      notification: { title: "بوکورا", body: "یک پیام تازه داری" },
      android: { collapse_key: collapse, notification: { channel_id: channel } },
      data: { k: code, i: FCM_ID },
    },
  };
}

function withText(title: string, body: string) {
  const m = structuredClone(FCM_OK.message);
  m.notification = { title, body };
  return { message: m };
}

Deno.test("/fcm accepts every app push code on its own channel and collapse key", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    assertEquals(FCM_TITLE_MAX, 40);
    assertEquals(FCM_BODY_MAX, 160);
    for (const [code, category] of FCM_APP_PUSH_CODES) {
      const collapse = FCM_COLLAPSE_KEYS.find(([c]) => c === category)![1];
      const audiences = FCM_CODE_AUDIENCES.filter(([c]) => c === code).map(([, a]) => a);
      assert(audiences.length > 0, code);
      for (const aud of audiences) {
        const channel = FCM_CHANNELS.find(([a, c]) => a === aud && c === category)![2];
        const body = withShape(code, channel, collapse);
        assert(isFcmMessageBody(body), `${code} ${aud}`);
        const res = await handleRequest(fcmSend(body), env(FCM_ENV));
        assertEquals(res.status, 200, `${code} ${aud}`);
      }
    }
    assertEquals(stub.captured.length, FCM_CODE_AUDIENCES.length);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm refuses a code on another category's channel", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    for (
      const bad of [
        withShape("v1", "offers_v1", "bk-visits"),
        withShape("o1", "offers_v1", "bk-visits"),
        withShape("s1", "appointments_v2", "bk-bell"),
        withShape("s1", "bookora_v1", "bk-bell"), // staff bell on a bookora channel
        withShape("m1", "clinic_bell", "bk-messages"), // patient code on a staff-only channel
        withShape("b1", "clinic_bell", "bk-bookora"), // b1 is not a bell
        withShape("zz", "updates_v1", "bk-updates"),
        withShape("p1", "offers_v1", "bk-club"), // a cycle code on the club channel
        withShape("c3", "offers_v1", "bk-updates"),
        withShape("o1", "updates_v1", "bk-updates"), // a club code on the cycle channel
      ]
    ) {
      assertEquals((await handleRequest(fcmSend(bad), env(FCM_ENV))).status, 400);
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm refuses a message missing the notification, android or data block", () => {
  for (const block of ["notification", "android", "data", "token"]) {
    const m: Record<string, unknown> = structuredClone(FCM_OK.message);
    delete m[block];
    assertEquals(isFcmMessageBody({ message: m }), false, block);
  }
  const noChannel = structuredClone(FCM_OK.message) as Record<string, any>;
  delete noChannel.android.notification;
  assertEquals(isFcmMessageBody({ message: noChannel }), false);
  const noCollapse = structuredClone(FCM_OK.message) as Record<string, any>;
  delete noCollapse.android.collapse_key;
  assertEquals(isFcmMessageBody({ message: noCollapse }), false);
});

Deno.test("/fcm refuses a title over 40, a body over 160 or an empty one", () => {
  assert(isFcmMessageBody(withText("ب".repeat(40), "ب".repeat(160))));
  // code points, not UTF-16 units
  assert(isFcmMessageBody(withText("😀".repeat(40), "😀".repeat(160))));
  for (
    const [title, body] of [
      ["ب".repeat(41), "x"],
      ["x", "ب".repeat(161)],
      ["😀".repeat(41), "x"],
      ["", "x"],
      ["x", ""],
    ]
  ) {
    assertEquals(isFcmMessageBody(withText(title, body)), false, `${title.length}/${body.length}`);
  }
});

Deno.test("/fcm refuses a banned word, even split by a zero-width non-joiner", () => {
  for (const body of ["Your Cycle", "پریود نزدیک است", "پری\u200cود", "همراه شما"]) {
    assertEquals(isFcmMessageBody(withText("بوکورا", body)), false, body);
  }
});

Deno.test("a non-cycle code may say the cycle words", () => {
  for (const code of ["v1", "m1", "s1"]) {
    const cat = FCM_APP_PUSH_CODES.find(([c]) => c === code)![1];
    const collapse = FCM_COLLAPSE_KEYS.find(([c]) => c === cat)![1];
    const aud = FCM_CODE_AUDIENCES.find(([c]) => c === code)![1];
    const channel = FCM_CHANNELS.find(([a, c]) => a === aud && c === cat)![2];
    for (const text of ["شماره همراه", "Your Cycle"]) {
      for (const field of ["title", "body"]) {
        const b = withShape(code, channel, collapse);
        (b.message.notification as Record<string, string>)[field] = text;
        assert(isFcmMessageBody(b), `${code} ${field} ${text}`);
      }
    }
  }
});

Deno.test("a cycle code with a cycle word is refused", () => {
  for (const code of ["p1", "p2", "c1", "c8"]) {
    for (const text of ["همراه", "پریود"]) {
      const b = withShape(code, "updates_v1", "bk-updates");
      b.message.notification.body = text;
      assertEquals(isFcmMessageBody(b), false, `${code} ${text}`);
    }
  }
});

Deno.test("/fcm still accepts Part 7's cycle message unchanged", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    for (const code of ["p1", "p2", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]) {
      const body = withShape(code, "updates_v1", "bk-updates");
      assert(isFcmMessageBody(body), code);
    }
    const res = await handleRequest(fcmSend(FCM_OK), env(FCM_ENV));
    assertEquals(res.status, 200);
    assertEquals(JSON.parse(stub.captured[0].init.body as string), FCM_OK);
  } finally {
    stub.restore();
  }
});

Deno.test("/fcm still refuses topic, condition, apns, webpush and validate_only", async () => {
  const stub = stubFetch(() => new Response("{}", { status: 200 }));
  try {
    const m = FCM_OK.message;
    for (
      const bad of [
        { message: { ...m, topic: "all" } },
        { message: { ...m, condition: "'a' in topics" } },
        { message: { ...m, apns: {} } },
        { message: { ...m, webpush: {} } },
        { message: m, validate_only: true },
      ]
    ) {
      const res = await handleRequest(fcmSend(bad), env(FCM_ENV));
      assertEquals(res.status, 400, JSON.stringify(bad));
      assertEquals((await res.json()).error.code, "fcm_body_refused");
    }
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

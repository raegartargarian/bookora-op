/**
 * Tests for the Deno relay: path forwarding and the fail-closed secret guard.
 *
 * Run with `deno task test` (from this folder) or
 * `deno test --allow-env openai-proxy/deno/main_test.ts`.
 *
 * `globalThis.fetch` is stubbed so nothing ever leaves the machine; the stub
 * records the URL/method/headers/body the proxy would have sent upstream.
 */
import { assert, assertEquals } from "jsr:@std/assert@^1.0.8";
import {
  bearerKey,
  DEFAULT_TIMEOUT_MS,
  extractModel,
  handleRequest,
  isFetchTargetAllowed,
  isModelAllowed,
  isPushEndpointAllowed,
  parseAllowedModels,
  PUSH_MAX_BODY_BYTES,
  type RealtimeDeps,
  type RelaySocket,
  resolveTelegramPath,
  resolveUpstreamPath,
  safeEqual,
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

// --- web push relay ------------------------------------------------------------

Deno.test("isPushEndpointAllowed admits only https push services", () => {
  assert(isPushEndpointAllowed("https://fcm.googleapis.com/fcm/send/abc"));
  assert(isPushEndpointAllowed("https://web.push.apple.com/QOx"));
  assert(isPushEndpointAllowed("https://updates.push.services.mozilla.com/wpush/v2/x"));
  assert(isPushEndpointAllowed("https://wns2-db5p.notify.windows.com/w/?token=x"));
  assertEquals(isPushEndpointAllowed("http://fcm.googleapis.com/fcm/send/abc"), null);
  assertEquals(isPushEndpointAllowed("https://fcm.googleapis.com:8443/x"), null);
  assertEquals(isPushEndpointAllowed("https://evil.com/fcm.googleapis.com"), null);
  assertEquals(isPushEndpointAllowed("https://fcm.googleapis.com.evil.com/x"), null);
  assertEquals(isPushEndpointAllowed("https://push.apple.com.evil.com/x"), null);
  assertEquals(isPushEndpointAllowed("https://notpush.apple.com/x"), null);
  assertEquals(isPushEndpointAllowed("https://u:p@fcm.googleapis.com/x"), null);
  assertEquals(isPushEndpointAllowed("https://127.0.0.1/x"), null);
  assertEquals(isPushEndpointAllowed(null), null);
  assertEquals(isPushEndpointAllowed("nope"), null);
});

Deno.test("/push needs the secret, POST, an allowed endpoint and a small body", async () => {
  const stub = stubFetch(() => new Response("", { status: 201 }));
  const endpoint = "https://fcm.googleapis.com/fcm/send/abc";
  const q = "/push?endpoint=" + encodeURIComponent(endpoint);
  try {
    const noSecret = await handleRequest(
      new Request("https://p.example" + q, { method: "POST", body: "x" }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(noSecret.status, 403);

    const get = await handleRequest(
      new Request("https://p.example" + q, { headers: { "x-proxy-secret": SECRET } }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(get.status, 405);

    const bad = await handleRequest(
      new Request(
        "https://p.example/push?endpoint=" + encodeURIComponent("https://evil.com/x"),
        { method: "POST", headers: { "x-proxy-secret": SECRET }, body: "x" },
      ),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(bad.status, 400);

    const big = await handleRequest(
      new Request("https://p.example" + q, {
        method: "POST",
        headers: { "x-proxy-secret": SECRET },
        body: new Uint8Array(PUSH_MAX_BODY_BYTES + 1),
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(big.status, 413);
    assertEquals(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

Deno.test("/push forwards only the Web Push headers and never follows redirects", async () => {
  const stub = stubFetch(() => new Response("gone", { status: 410 }));
  const endpoint = "https://web.push.apple.com/QOx?x=1";
  try {
    const res = await handleRequest(
      new Request("https://p.example/push?endpoint=" + encodeURIComponent(endpoint), {
        method: "POST",
        headers: {
          "x-proxy-secret": SECRET,
          "ttl": "86400",
          "urgency": "normal",
          "topic": "booking",
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          "authorization": "vapid t=abc, k=def",
          "cookie": "leak=1",
          "x-forwarded-for": "1.2.3.4",
        },
        body: new Uint8Array([1, 2, 3]),
      }),
      env({ PROXY_SECRET: SECRET }),
    );
    assertEquals(res.status, 410);
    assertEquals(await res.text(), "gone");
    assertEquals(stub.captured.length, 1);
    const sent = stub.captured[0];
    assertEquals(sent.url, endpoint);
    assertEquals(sent.init.method, "POST");
    assertEquals(sent.init.redirect, "manual");
    const headers = new Headers(sent.init.headers);
    assertEquals(headers.get("authorization"), "vapid t=abc, k=def");
    assertEquals(headers.get("ttl"), "86400");
    assertEquals(headers.get("content-encoding"), "aes128gcm");
    assertEquals(headers.get("cookie"), null);
    assertEquals(headers.get("x-forwarded-for"), null);
    assertEquals(headers.get("x-proxy-secret"), null);
    assertEquals(new Uint8Array(sent.init.body as ArrayBuffer), new Uint8Array([1, 2, 3]));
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
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${file ? '; filename="a.webm"' : ""}\r\n\r\n${value}\r\n`
    )
    .join("") + `--${boundary}--\r\n`;
  return { body, type: `multipart/form-data; boundary=${quoted ? `"${boundary}"` : boundary}` };
}

Deno.test("extractModel reads the model part of a multipart body", () => {
  const enc = new TextEncoder();
  for (const quoted of [false, true]) {
    const { body, type } = multipart([["file", "AUDIO", true], ["model", "gpt-4o-transcribe"]], "b-1", quoted);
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
    const ok = await handleRequest(send([["file", "AUDIO", true], ["model", "gpt-4o-transcribe"]]), vars);
    assertEquals(ok.status, 200);
    assertEquals(stub.captured.length, 1);
    assertEquals(
      new TextDecoder().decode(stub.captured[0].init.body as Uint8Array),
      multipart([["file", "AUDIO", true], ["model", "gpt-4o-transcribe"]]).body,
    );
    const bad = await handleRequest(send([["file", "AUDIO", true], ["model", "gpt-9-secret"]]), vars);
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
  for (const n of ['name="model"', "name=model", 'name = "model"', "NAME=model", "name*=utf-8''model", 'name="MODEL"']) {
    assertEquals(x(part(cd(n), "gpt-4o-transcribe") + end)?.toLowerCase(), "gpt-4o-transcribe", n);
  }
  const fake = '\r\nxx--B\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-4o-transcribe';
  assertEquals(
    x(part(cd('name="file"; filename="a"'), "AUDIO" + fake) + part(cd("name=model"), "gpt-9-secret") + end),
    "gpt-9-secret",
  );
  assertEquals(
    x(part(cd("name=model"), "gpt-9-secret") + end + part(cd('name="model"'), "gpt-4o-transcribe")),
    "gpt-9-secret",
  );
  assertEquals(x(part(cd('name="model"'), "gpt-4o-transcribe") + part(cd("name=model"), "gpt-9-secret") + end), null);
  assertEquals(x(part(cd('name="model"; name="file"'), "gpt-4o-transcribe") + end), null);
  assertEquals(x(part(cd('name="model"') + "\r\n ;x=1", "gpt-4o-transcribe") + end), null);
  assertEquals(x(part(cd('name="model"'), "gpt-4o-transcribe")), null);
  assertEquals(x('--B\nContent-Disposition: form-data; name="model"\n\ngpt-4o-transcribe\n--B--\n'), null);
});

Deno.test("multipart header scanning is linear on a pathological header line", () => {
  const T = "multipart/form-data; boundary=B";
  const evil = "content-disposition:;".repeat(50_000);
  const t0 = performance.now();
  assertEquals(extractModel(new TextEncoder().encode(`--B\r\n${evil}\r\n\r\nx\r\n--B--\r\n`), T), null);
  if (performance.now() - t0 >= 200) throw new Error("too slow");
});

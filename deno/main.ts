/**
 * Deno Deploy entrypoint — a transparent relay to the OpenAI API.
 *
 * Bookora's API server runs on an Iranian VPS that cannot reach
 * `api.openai.com` (both the filtering on the way out and OpenAI's own
 * geo-blocking on the way in). This proxy — hosted abroad — sits in the middle:
 *
 *   backend (Iran VPS) ──HTTPS──▶ this proxy (abroad) ──HTTPS──▶ api.openai.com
 *
 * It forwards the whole `/v1/...` path through, preserves status codes and
 * OpenAI's error JSON verbatim, and streams SSE responses back byte-for-byte
 * without buffering.
 *
 * The backend drives the Responses API in background mode: `POST /v1/responses`
 * with `background:true` returns an id within seconds, then `GET
 * /v1/responses/{id}` is polled and `POST /v1/responses/{id}/cancel` is sent on
 * its own deadline. Every exchange is short, so no single request comes near
 * this relay's header timeout or the hosting platform's request cutoff. Those
 * paths need no special handling: any `/v1/*` path and method is forwarded.
 *
 * **No API key is stored here.** The key travels in the `Authorization` header
 * on every request, from the backend, and is forwarded untouched. A request
 * without that header is rejected with 401 — the proxy has nothing to fall back
 * on, by design.
 *
 * Deploy:
 *   - Dashboard: https://dash.deno.com → New Project → deploy this file from Git.
 *   - or CLI:  deployctl deploy --project=<name> openai-proxy/deno/main.ts
 *
 * Env vars to set in the Deno project:
 *   - PROXY_SECRET        REQUIRED guard; matches OPENAI_PROXY_SECRET on the
 *                         backend. The guard fails CLOSED: without it the relay
 *                         refuses every request with 503 and `/healthz` reports
 *                         `misconfigured`, because a relay that serves without a
 *                         secret is an open relay to api.openai.com on our
 *                         hostname.
 *   - ALLOWED_MODELS      optional comma-separated model allowlist. Entries are
 *                         exact ids, or a prefix ending in `*` (`gpt-5*` matches
 *                         `gpt-5`, `gpt-5-mini`, `gpt-5-2025-08-07`). It must list
 *                         BOTH the backend's primary and fallback model, e.g.
 *                         `gpt-6.1-sol,gpt-5*,gpt-4.1,gpt-image-1,text-embedding-3-small`, or the fallback is refused with 403.
 *   - MAX_BODY_BYTES      optional request-body cap (default 2097152 = 2 MiB)
 *   - FETCH_ALLOWED_HOSTS  optional host allowlist for `/fetch` (`*.example.com` ok)
 *   - FETCH_MAX_BODY_BYTES optional cap for `/fetch` responses (default 15 MiB)
 *   - TELEGRAM_MAX_BODY_BYTES optional cap for `/telegram/*` uploads (default 10 MiB)
 *   - WEBPUSH_MAX_BODY_BYTES optional cap for `/webpush` bodies (default 8192)
 *   - FCM_PROJECT_ID      the one Firebase project `/fcm/*` may send for; unset,
 *                         the FCM route answers 503 `fcm_not_configured`
 *   - REALTIME_MAX_SECONDS optional cap on one `/v1/realtime` WebSocket session
 *                         (default 1800). ALLOWED_MODELS must admit the phone
 *                         assistant's model too, e.g. `gpt-realtime*`.
 *   - UPSTREAM_TIMEOUT_MS optional time to wait for upstream response HEADERS
 *                         (default 120000). Once headers arrive the timer is
 *                         cleared so long streaming generations are never cut.
 *                         Background create/poll/cancel answer in seconds; the
 *                         generous default only covers the backend's synchronous
 *                         fallback for an account that rejects `background`.
 *   - OPENAI_UPSTREAM     optional https origin of ANOTHER Bookora relay that
 *                         `/v1/*` is sent to instead of api.openai.com, with
 *                         `x-proxy-secret` = OPENAI_UPSTREAM_PROXY_SECRET
 *                         (default PROXY_SECRET). Set on the Cloudflare build:
 *                         a Worker's own call to api.openai.com carries the
 *                         visitor's country (Iran) and is refused, so it hands
 *                         OpenAI traffic to the Deno relay. `/v1/realtime` is
 *                         not chained (a WebSocket cannot carry the header).
 *                         Unset on Deno.
 *
 * Backend wiring:
 *   OPENAI_BASE_URL=https://ai.bookora.net/v1
 *   OPENAI_API_KEY=sk-...
 *   OPENAI_PROXY_SECRET=<same value as PROXY_SECRET>
 */

const UPSTREAM_ORIGIN = "https://api.openai.com";

/**
 * ── TELEGRAM ─────────────────────────────────────────────────────────────────
 *
 * `api.telegram.org` is filtered from the VPS too, so the blog autopost to the
 * `@bookora_smart` channel rides this same relay:
 *
 *   POST /telegram/bot<token>/<method>  ──▶  https://api.telegram.org/bot<token>/<method>
 *
 * Behind the SAME `x-proxy-secret` guard as `/v1/*`, and narrower than it: only
 * the Bot API methods the backend actually calls are forwarded, so a leaked
 * secret cannot turn this into a general Telegram relay. The bot token travels
 * in the path from the backend and is never stored here — the same stance as
 * the OpenAI key. Photos are uploaded as multipart bytes (Telegram's servers
 * cannot fetch an image from an Iranian host), so the body cap is its own:
 * `TELEGRAM_MAX_BODY_BYTES`, default 10 MiB — Bot API `sendPhoto` allows 10 MB.
 */
const TELEGRAM_ORIGIN = "https://api.telegram.org";
const TELEGRAM_PATH = /^\/telegram\/(bot\d+:[A-Za-z0-9_-]+)\/([A-Za-z]+)$/;
export const TELEGRAM_METHODS = new Set([
  "getMe",
  "getChat",
  "sendMessage",
  "sendPhoto",
  // The daily quiz (a native quiz poll) and the share button retarget.
  "sendPoll",
  "editMessageReplyMarkup",
]);
const DEFAULT_TELEGRAM_MAX_BODY_BYTES = 10 * 1024 * 1024;

/** `/telegram/bot<token>/<method>` → the upstream path, or null when not allowed. */
export function resolveTelegramPath(pathname: string): string | null {
  const match = TELEGRAM_PATH.exec(pathname);
  if (!match) return null;
  const [, bot, method] = match;
  if (!TELEGRAM_METHODS.has(method)) return null;
  return `/${bot}/${method}`;
}

/**
 * ── SOURCE FETCH ─────────────────────────────────────────────────────────────
 *
 * The blog pipeline reads RSS feeds, articles and their hero images from
 * international beauty sites, some of which are filtered from the VPS. The
 * backend tries direct first and falls back here:
 *
 *   GET /fetch?url=<urlencoded https URL>   ──▶  that URL, body passed through
 *
 * Behind the same `x-proxy-secret`. GET only, https only, no IP literals or
 * localhost, redirects followed but re-checked, body capped by
 * `FETCH_MAX_BODY_BYTES` (default 15 MiB). `FETCH_ALLOWED_HOSTS` (optional,
 * comma-separated, `*.example.com` allowed) narrows it further.
 */
const DEFAULT_FETCH_MAX_BODY_BYTES = 15 * 1024 * 1024;

export function isFetchTargetAllowed(
  raw: string | null,
  allowedHosts: string | undefined,
): URL | null {
  if (!raw) return null;
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return null;
  }
  if (target.protocol !== "https:" || target.username || target.password) return null;
  const host = target.hostname.toLowerCase();
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") ||
    /^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")
  ) {
    return null;
  }
  const allow = (allowedHosts ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (allow.length > 0) {
    const ok = allow.some((entry) =>
      entry.startsWith("*.")
        ? host === entry.slice(2) || host.endsWith(entry.slice(1))
        : host === entry
    );
    if (!ok) return null;
  }
  return target;
}

async function relayFetch(request: Request, url: URL, env: EnvSource): Promise<Response> {
  if (request.method !== "GET") {
    return apiError(405, "Method not allowed.", "method_not_allowed");
  }
  let target = isFetchTargetAllowed(url.searchParams.get("url"), env.get("FETCH_ALLOWED_HOSTS"));
  if (!target) return apiError(400, "url must be an allowed https URL.", "invalid_url");

  const maxBodyBytes = positiveInt(env.get("FETCH_MAX_BODY_BYTES"), DEFAULT_FETCH_MAX_BODY_BYTES);
  const timeoutMs = positiveInt(env.get("UPSTREAM_TIMEOUT_MS"), DEFAULT_TIMEOUT_MS);
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = {
    "user-agent": "Mozilla/5.0 (compatible; BookoraBot/1.0; +https://bookora.net)",
    "accept": request.headers.get("accept") ?? "*/*",
  };
  try {
    // Redirects by hand so every hop passes the same target check.
    for (let hop = 0; hop < 5; hop++) {
      const upstream = await fetch(target.href, { headers, redirect: "manual", signal });
      const location = upstream.headers.get("location");
      if (upstream.status >= 300 && upstream.status < 400 && location) {
        const next = isFetchTargetAllowed(
          new URL(location, target).href,
          env.get("FETCH_ALLOWED_HOSTS"),
        );
        if (!next) return apiError(400, "Redirect to a disallowed URL.", "invalid_redirect");
        target = next;
        continue;
      }
      const declared = Number(upstream.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        return apiError(413, `Upstream body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
      }
      const body = await upstream.arrayBuffer();
      if (body.byteLength > maxBodyBytes) {
        return apiError(413, `Upstream body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
      }
      return new Response(body, {
        status: upstream.status,
        headers: {
          "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
          "x-final-url": target.href,
          "cache-control": "no-store",
        },
      });
    }
    return apiError(508, "Too many redirects.", "too_many_redirects");
  } catch (err) {
    return apiError(502, `Fetch failed: ${(err as Error).message}`, "upstream_unreachable");
  }
}

/**
 * ── ZERNIO ───────────────────────────────────────────────────────────────────
 *
 * Instagram DMs ride Zernio (zernio.com), which the VPS cannot reach either:
 *
 *   <METHOD> /zernio/api/v1/<path>  ──▶  https://zernio.com/api/v1/<path>
 *
 * Behind the same `x-proxy-secret`, and narrower than `/v1/*`: only the
 * method + path pairs the backend calls are forwarded (`ZERNIO_PATHS`) — DMs,
 * comments, publishing a post NOW, reading a post, the publishing quota and
 * analytics. Nothing can be scheduled or deleted at the provider through this
 * route, and the Zernio key is never stored here: a leaked proxy secret alone
 * can do nothing.
 * Only `authorization`, `content-type` and `idempotency-key` go upstream (no
 * cookie, no forwarded-for). Bookora's Zernio key travels in `Authorization`
 * from the backend and is never stored here — the OpenAI key's stance. The
 * OpenAI model allowlist does not apply. Redirects are passed back, never
 * followed (an attachment answer may be a 302 to Meta's CDN, which the backend
 * then fetches through `/fetch`). Body cap: `ZERNIO_MAX_BODY_BYTES` (default
 * 2 MiB), checked on the declared length and on the bytes read.
 */
const ZERNIO_ORIGIN = "https://zernio.com";
const DEFAULT_ZERNIO_MAX_BODY_BYTES = 2 * 1024 * 1024;
/** One id segment: letters, digits, `_`, `-`, and an encoded `+` / `=` (base64 message ids). */
const ZID = "(?:[A-Za-z0-9_-]|%2[Bb]|%3[Dd]){1,256}";

export const ZERNIO_PATHS: ReadonlyArray<{ methods: readonly string[]; pattern: RegExp }> = [
  { methods: ["GET", "POST"], pattern: /^\/profiles$/ },
  { methods: ["GET"], pattern: /^\/connect\/instagram$/ },
  { methods: ["GET"], pattern: /^\/accounts$/ },
  { methods: ["DELETE"], pattern: new RegExp(`^/accounts/${ZID}$`) },
  { methods: ["GET"], pattern: /^\/inbox\/conversations$/ },
  { methods: ["GET", "POST"], pattern: new RegExp(`^/inbox/conversations/${ZID}/messages$`) },
  {
    methods: ["GET"],
    pattern: new RegExp(`^/inbox/conversations/${ZID}/messages/${ZID}/attachments/\\d{1,2}$`),
  },
  // Public reply to a comment, and the one private reply (DM) a comment allows.
  { methods: ["POST"], pattern: new RegExp(`^/inbox/comments/${ZID}$`) },
  { methods: ["POST"], pattern: new RegExp(`^/inbox/comments/${ZID}/${ZID}/private-reply$`) },
  { methods: ["GET", "POST", "PUT", "DELETE"], pattern: /^\/webhooks\/settings$/ },
  { methods: ["GET", "PUT"], pattern: /^\/content-retention$/ },
  // Publishing: a post NOW (create, find by externalId), reading one, the media
  // presign (the upload itself goes straight to the storage host, not here),
  // the publishing quota. No DELETE/PUT of a post: nothing is scheduled or
  // removed at the provider.
  { methods: ["GET", "POST"], pattern: /^\/posts$/ },
  { methods: ["GET"], pattern: new RegExp(`^/posts/${ZID}$`) },
  { methods: ["POST"], pattern: /^\/media\/presign$/ },
  { methods: ["GET"], pattern: new RegExp(`^/accounts/${ZID}/instagram/publishing-limit$`) },
  // Analytics (reads only).
  { methods: ["GET"], pattern: /^\/analytics$/ },
  { methods: ["GET"], pattern: new RegExp(`^/accounts/${ZID}/instagram/stories/${ZID}/insights$`) },
  {
    methods: ["GET"],
    pattern: /^\/analytics\/instagram\/(?:account-insights|demographics|follower-history)$/,
  },
];

/** `/zernio/api/v1/<path>` → `/api/v1/<path>`, or null when the pair is not allowlisted. */
export function resolveZernioPath(method: string, pathname: string): string | null {
  const prefix = "/zernio/api/v1/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length - 1);
  // Never a dot segment or an encoded slash/dot, whatever a pattern would say.
  if (/(^|\/)\.\.?(\/|$)/.test(rest) || /%2[Ff]|%2[Ee]|%5[Cc]|\\/.test(rest)) return null;
  const upper = method.toUpperCase();
  const allowed = ZERNIO_PATHS.some((p) => p.methods.includes(upper) && p.pattern.test(rest));
  return allowed ? `/api/v1${rest}` : null;
}

const ZERNIO_FORWARDED_HEADERS = ["authorization", "content-type", "idempotency-key"];
const ZERNIO_RETURNED_HEADERS = [
  "content-type",
  "retry-after",
  "location",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "idempotent-replayed",
];

/** Read a request body, refusing past `max` bytes as they arrive. */
async function readCapped(request: Request, max: number): Promise<ArrayBuffer | "too_large"> {
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return "too_large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

async function relayZernio(request: Request, url: URL, env: EnvSource): Promise<Response> {
  const upstreamPath = resolveZernioPath(request.method, url.pathname);
  if (!upstreamPath) {
    return apiError(404, "Not an allowed Zernio API call.", "unknown_path");
  }
  if (!request.headers.get("authorization")) {
    return apiError(
      401,
      "Missing Authorization header. This proxy stores no API key; the caller must send it.",
      "missing_authorization",
      "invalid_request_error",
    );
  }
  const maxBodyBytes = positiveInt(env.get("ZERNIO_MAX_BODY_BYTES"), DEFAULT_ZERNIO_MAX_BODY_BYTES);
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
  }
  let body: ArrayBuffer | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const read = await readCapped(request, maxBodyBytes);
    if (read === "too_large") {
      return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
    }
    body = read;
  }
  const headers = new Headers();
  for (const name of ZERNIO_FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const timeoutMs = positiveInt(env.get("UPSTREAM_TIMEOUT_MS"), DEFAULT_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await fetch(`${ZERNIO_ORIGIN}${upstreamPath}${url.search}`, {
      method: request.method,
      headers,
      body: body && body.byteLength > 0 ? body : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = (err as Error).name === "TimeoutError";
    return apiError(
      timedOut ? 504 : 502,
      timedOut ? `Zernio did not respond within ${timeoutMs}ms.` : "Zernio upstream failed.",
      timedOut ? "upstream_timeout" : "upstream_unreachable",
    );
  }
  const out = new Headers({ "cache-control": "no-store" });
  for (const name of ZERNIO_RETURNED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

/**
 * ── FCM (app push) ───────────────────────────────────────────────────────────
 *
 * Every app push category, both Bookora apps, one pinned project, a closed
 * shape. The notifications go out through Firebase Cloud Messaging,
 * which the VPS cannot reach. Two method + path pairs only (`FCM_PATHS`):
 *
 *   POST /fcm/token                                  ──▶  https://oauth2.googleapis.com/token
 *   POST /fcm/v1/projects/<id>/messages:send         ──▶  https://fcm.googleapis.com/v1/projects/<id>/messages:send
 *
 * Behind the same `x-proxy-secret`, and narrower still: ONE pinned project
 * (`FCM_PROJECT_ID`; another project's segment is 404, unset is 503
 * `fcm_not_configured`), no query string, no dot segment or encoded slash. The
 * token call must be a jwt-bearer grant (`isFcmTokenBody`: exactly
 * `grant_type` + `assertion`) and the send call the closed message shape
 * (`isFcmMessageBody`: `token`, `notification` title/body of 1–40 / 1–160
 * characters, the Android collapse key and channel the code's category owns,
 * and `data` of exactly `k` (a known code) + `i` (a 22-character opaque id) —
 * `l1`, a delivered Lunavia order, may add `type: "lunavia_purchase"` and its
 * `orderNumber`, both or neither; every block is required) — anything else is
 * 400 `fcm_body_refused` before any upstream call, so nothing about a person's
 * cycle can ride this route. No key is stored here: the service account's
 * signed assertion and the access token travel from the backend, the latter in
 * `Authorization` on the send call (401 without it). Only `content-type` (and
 * `authorization` on send) go upstream; redirects are passed back, never
 * followed. Every answer that came from Google carries `x-fcm-upstream: 1`, so
 * the backend never drops a device on the relay's own refusal. Body cap 4 KiB,
 * declared and read. Nothing here is logged.
 */
export const FCM_PATHS: ReadonlyArray<
  { method: "POST"; pattern: RegExp; upstream: "token" | "send" }
> = [
  { method: "POST", pattern: /^\/fcm\/token$/, upstream: "token" },
  {
    method: "POST",
    pattern: /^\/fcm\/v1\/projects\/([a-z0-9-]{6,30})\/messages:send$/,
    upstream: "send",
  },
];
export const FCM_MESSAGE_KEYS = ["token", "notification", "android", "data"];
export const FCM_DATA_KEYS = ["k", "i"];
/** `data` of an `l1` push that names its Lunavia order (bk-fcm's `LUNAVIA_PURCHASE_DATA_KEYS`). */
export const FCM_LUNAVIA_PURCHASE_DATA_KEYS = ["k", "i", "type", "orderNumber"];
const FCM_LUNAVIA_ORDER_NUMBER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const FCM_NOTIFICATION_KEYS = ["title", "body"];
const FCM_ANDROID_KEYS = ["collapse_key", "notification"];
export const FCM_APP_PUSH_CODES: ReadonlyArray<readonly [string, string]> = [
  ["p1", "cycle"],
  ["p2", "cycle"],
  ["c1", "cycle"],
  ["c2", "cycle"],
  ["c3", "cycle"],
  ["c4", "cycle"],
  ["c5", "cycle"],
  ["c6", "cycle"],
  ["c7", "cycle"],
  ["c8", "cycle"],
  ["v1", "visits"],
  ["v2", "visits"],
  ["v3", "visits"],
  ["v4", "visits"],
  ["v5", "visits"],
  ["v6", "visits"],
  ["m1", "messages"],
  ["m2", "messages"],
  ["m3", "messages"],
  ["m4", "messages"],
  ["o1", "club"],
  ["o2", "club"],
  ["h1", "habits"],
  ["h2", "habits"],
  ["h3", "habits"],
  ["h4", "habits"],
  ["h5", "habits"],
  ["h6", "habits"],
  ["b1", "bookora"],
  ["s1", "bell"],
  ["t1", "together"],
  ["t2", "together"],
  ["t3", "together"],
  ["j1", "bookora"],
  ["l1", "bookora"],
  ["d1", "messages"],
  ["d2", "messages"],
];
/** [code, audience] for every audience a code may go to. */
export const FCM_CODE_AUDIENCES: ReadonlyArray<readonly [string, string]> = [
  ["p1", "PATIENT"],
  ["p2", "PATIENT"],
  ["c1", "PATIENT"],
  ["c2", "PATIENT"],
  ["c3", "PATIENT"],
  ["c4", "PATIENT"],
  ["c5", "PATIENT"],
  ["c6", "PATIENT"],
  ["c7", "PATIENT"],
  ["c8", "PATIENT"],
  ["v1", "PATIENT"],
  ["v2", "PATIENT"],
  ["v3", "PATIENT"],
  ["v4", "PATIENT"],
  ["v5", "PATIENT"],
  ["v6", "PATIENT"],
  ["m1", "PATIENT"],
  ["m2", "PATIENT"],
  ["m3", "PATIENT"],
  ["m4", "PATIENT"],
  ["o1", "PATIENT"],
  ["o2", "PATIENT"],
  ["h1", "PATIENT"],
  ["h2", "PATIENT"],
  ["h3", "PATIENT"],
  ["h4", "PATIENT"],
  ["h5", "PATIENT"],
  ["h6", "PATIENT"],
  ["b1", "PATIENT"],
  ["b1", "STAFF"],
  ["s1", "STAFF"],
  ["t1", "PATIENT"],
  ["t2", "PATIENT"],
  ["t3", "PATIENT"],
  ["j1", "PATIENT"],
  ["l1", "PATIENT"],
  ["d1", "PATIENT"],
  ["d2", "PATIENT"],
];
/** [audience, category, Android channel]. */
export const FCM_CHANNELS: ReadonlyArray<readonly [string, string, string]> = [
  ["PATIENT", "visits", "appointments_v2"],
  ["PATIENT", "messages", "messages_v1"],
  ["PATIENT", "club", "offers_v1"],
  ["PATIENT", "habits", "moments_v1"],
  ["PATIENT", "bookora", "bookora_v1"],
  ["PATIENT", "cycle", "updates_v1"],
  ["PATIENT", "together", "together_v1"],
  ["STAFF", "bell", "clinic_bell"],
  ["STAFF", "bookora", "bookora_v1"],
];
/** [category, collapse key]. */
export const FCM_COLLAPSE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["cycle", "bk-updates"],
  ["visits", "bk-visits"],
  ["messages", "bk-messages"],
  ["club", "bk-club"],
  ["habits", "bk-habits"],
  ["bookora", "bk-bookora"],
  ["bell", "bk-bell"],
  ["together", "bk-together"],
];
export const FCM_TITLE_MAX = 40;
export const FCM_BODY_MAX = 160;
export const FCM_OPAQUE_ID_LENGTH = 22;
/** Lower case; matched as substrings of the lower-cased envelope of a cycle push only. */
export const FCM_BANNED_WORDS = [
  "cycle", "period", "partner", "pregnan", "ovulat", "fertil", "phase", "mood",
  "چرخه", "پریود", "همراه", "باردار", "تخمک", "بارور", "فاز",
];
const FCM_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SEND_ORIGIN = "https://fcm.googleapis.com";
const FCM_JWT_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const FCM_MAX_BODY_BYTES = 4096;
const FCM_PROJECT_PATTERN = /^[a-z0-9-]{6,30}$/;

/** The upstream of an allowed FCM call, or null for anything else. */
export function resolveFcmTarget(
  method: string,
  pathname: string,
  search: string,
  projectId: string | undefined,
): { kind: "token" | "send"; url: string } | null {
  if (method !== "POST" || search !== "") return null;
  if (typeof projectId !== "string" || !FCM_PROJECT_PATTERN.test(projectId)) return null;
  // Never a dot segment or an encoded slash/dot/backslash, whatever a pattern would say.
  if (/(^|\/)\.\.?(\/|$)/.test(pathname) || /%|\\/.test(pathname)) return null;
  for (const pair of FCM_PATHS) {
    const match = pair.pattern.exec(pathname);
    if (!match || method !== pair.method) continue;
    if (pair.upstream === "token") return { kind: "token", url: FCM_TOKEN_URL };
    if (!safeEqual(match[1], projectId)) return null;
    return { kind: "send", url: `${FCM_SEND_ORIGIN}/v1/projects/${projectId}/messages:send` };
  }
  return null;
}

/** Form-encoded, exactly `grant_type` (jwt-bearer) and `assertion` (three base64url segments). */
export function isFcmTokenBody(text: string): boolean {
  const pairs = text.split("&");
  if (pairs.length !== 2) return false;
  const seen = new Map<string, string>();
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) return false;
    let name: string;
    let value: string;
    try {
      name = decodeURIComponent(pair.slice(0, eq));
      value = decodeURIComponent(pair.slice(eq + 1));
    } catch {
      return false;
    }
    if (seen.has(name)) return false;
    seen.set(name, value);
  }
  if (seen.size !== 2 || seen.get("grant_type") !== FCM_JWT_GRANT) return false;
  const assertion = seen.get("assertion");
  return typeof assertion === "string" &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(assertion);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function stringLeaves(value: Record<string, unknown>): boolean {
  return Object.values(value).every((leaf) => typeof leaf === "string");
}

function fcmCodeCategory(code: string): string | undefined {
  return FCM_APP_PUSH_CODES.find(([c]) => c === code)?.[1];
}

/** The code's category owns the collapse key, and the channel is that category's for an audience the code may go to. */
function fcmPairs(code: string, collapse: string, channel: string): boolean {
  const category = fcmCodeCategory(code);
  if (category === undefined) return false;
  if (!FCM_COLLAPSE_KEYS.some(([c, key]) => c === category && key === collapse)) return false;
  return FCM_CODE_AUDIENCES.some(([c, aud]) =>
    c === code && FCM_CHANNELS.some(([a, cat, ch]) => a === aud && cat === category && ch === channel)
  );
}

function fcmTextFits(n: Record<string, unknown>): boolean {
  for (const [field, max] of [["title", FCM_TITLE_MAX], ["body", FCM_BODY_MAX]] as const) {
    const text = n[field];
    if (typeof text !== "string") return false;
    const length = [...text].length; // code points, as the VPS counts chars
    if (length === 0 || length > max) return false;
  }
  return true;
}

/** `{ message }` only, in the closed shape (v2: every block required, the code, pairing and text judged); every leaf a string. */
export function isFcmMessageBody(json: unknown): boolean {
  if (!isPlainObject(json) || !onlyKeys(json, ["message"])) return false;
  const message = json.message;
  if (!isPlainObject(message) || !onlyKeys(message, FCM_MESSAGE_KEYS)) return false;
  if (typeof message.token !== "string" || message.token.length === 0) return false;
  const n = message.notification;
  if (!isPlainObject(n) || !onlyKeys(n, FCM_NOTIFICATION_KEYS) || !stringLeaves(n)) return false;
  if (!fcmTextFits(n)) return false;
  const a = message.android;
  if (!isPlainObject(a) || !onlyKeys(a, FCM_ANDROID_KEYS)) return false;
  const collapse = a.collapse_key;
  if (typeof collapse !== "string" || !FCM_COLLAPSE_KEYS.some(([, key]) => key === collapse)) {
    return false;
  }
  const an = a.notification;
  if (!isPlainObject(an) || Object.keys(an).length !== 1) return false;
  const channel = an.channel_id;
  if (typeof channel !== "string" || !FCM_CHANNELS.some(([, , ch]) => ch === channel)) return false;
  const d = message.data;
  if (!isPlainObject(d) || !stringLeaves(d)) return false;
  const plain = Object.keys(d).length === FCM_DATA_KEYS.length && onlyKeys(d, FCM_DATA_KEYS);
  const lunavia = d.k === "l1" &&
    Object.keys(d).length === FCM_LUNAVIA_PURCHASE_DATA_KEYS.length &&
    onlyKeys(d, FCM_LUNAVIA_PURCHASE_DATA_KEYS) && d.type === "lunavia_purchase" &&
    typeof d.orderNumber === "string" && FCM_LUNAVIA_ORDER_NUMBER.test(d.orderNumber);
  if (!plain && !lunavia) return false;
  const k = d.k as string;
  const i = d.i as string;
  if (fcmCodeCategory(k) === undefined) return false;
  if (i.length !== FCM_OPAQUE_ID_LENGTH || !/^[A-Za-z0-9_-]+$/.test(i)) {
    return false;
  }
  if (!fcmPairs(k, collapse, channel)) return false;
  // Judged without the token and the opaque id (random-looking, no meaning). A
  // zero-width non-joiner would split «پری‌ود» past a substring match.
  const judged = JSON.stringify({
    message: { notification: n, android: a, data: { k } },
  }).replaceAll("\u200c", "").toLowerCase();
  // The word list guards cycle pushes only (by the code's category, owner decision Q11).
  if (fcmCodeCategory(k) !== "cycle") return true;
  return !FCM_BANNED_WORDS.some((word) => judged.includes(word));
}

async function relayFcm(request: Request, url: URL, env: EnvSource): Promise<Response> {
  const raw = env.get("FCM_PROJECT_ID")?.trim();
  const projectId = raw && FCM_PROJECT_PATTERN.test(raw) ? raw : undefined;
  const target = resolveFcmTarget(request.method, url.pathname, url.search, projectId);
  if (!target) {
    const shapeOnly = request.method === "POST" && url.search === "" &&
      FCM_PATHS.some((pair) => pair.pattern.test(url.pathname));
    if (!projectId && shapeOnly) {
      return apiError(503, "This relay has no FCM project configured.", "fcm_not_configured");
    }
    return apiError(404, "Not an allowed FCM call.", "unknown_path");
  }
  if (target.kind === "send" && !request.headers.get("authorization")) {
    return apiError(
      401,
      "Missing Authorization header. This proxy stores no key; the caller must send it.",
      "missing_authorization",
      "invalid_request_error",
    );
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > FCM_MAX_BODY_BYTES) {
    return apiError(413, `Request body exceeds ${FCM_MAX_BODY_BYTES} bytes.`, "payload_too_large");
  }
  const body = await readCapped(request, FCM_MAX_BODY_BYTES);
  if (body === "too_large") {
    return apiError(413, `Request body exceeds ${FCM_MAX_BODY_BYTES} bytes.`, "payload_too_large");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return apiError(400, "Not an allowed FCM request body.", "fcm_body_refused");
  }
  // What goes upstream is re-encoded from what was checked, never the raw
  // bytes: a duplicate key is read last-wins here and might be read
  // first-wins by Google.
  let checked: string | null = null;
  if (target.kind === "token") {
    if (isFcmTokenBody(text)) {
      const params = new URLSearchParams(text);
      checked = new URLSearchParams([
        ["grant_type", params.get("grant_type") ?? ""],
        ["assertion", params.get("assertion") ?? ""],
      ]).toString();
    }
  } else {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isFcmMessageBody(parsed)) checked = JSON.stringify(parsed);
    } catch {
      checked = null;
    }
  }
  if (checked === null) {
    return apiError(400, "Not an allowed FCM request body.", "fcm_body_refused");
  }
  const headers = new Headers();
  const forwarded = target.kind === "send" ? ["authorization", "content-type"] : ["content-type"];
  for (const name of forwarded) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const timeoutMs = positiveInt(env.get("UPSTREAM_TIMEOUT_MS"), DEFAULT_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await fetch(target.url, {
      method: "POST",
      headers,
      body: checked,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // Never the error's message: it may carry a device token.
    const timedOut = (err as Error).name === "TimeoutError";
    return apiError(
      timedOut ? 504 : 502,
      timedOut ? `FCM did not respond within ${timeoutMs}ms.` : "FCM upstream unreachable.",
      timedOut ? "upstream_timeout" : "upstream_unreachable",
    );
  }
  // The marker: this status is Google's own, never the relay's.
  const out = new Headers({ "cache-control": "no-store", "x-fcm-upstream": "1" });
  const contentType = upstream.headers.get("content-type");
  if (contentType) out.set("content-type", contentType);
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) out.set("retry-after", retryAfter);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

/**
 * ── WEB PUSH (patient PWA) ───────────────────────────────────────────────────
 *
 * The backend sends patient notifications as Web Push (RFC 8030, encrypted with
 * RFC 8291 and signed with VAPID on the VPS), but the VPS may not reach the
 * browser vendors' push services. It posts the finished request here instead:
 *
 *   POST /webpush?endpoint=<urlencoded subscription endpoint>  ──▶  that endpoint
 *
 * Behind the same `x-proxy-secret`, and narrow: POST only, https only, the host
 * exactly one of `WEBPUSH_HOSTS` with no port and no user-info (the backend's
 * `PUSH_SERVICE_HOSTS` is the same list; `push-hosts-parity.spec.ts` reads this
 * file). Only the Web Push headers in `WEBPUSH_FORWARDED_HEADERS` go upstream;
 * the body is already encrypted on the VPS and passes through byte for byte.
 * Redirects are never followed. The answer is the push service's status with
 * `retry-after` and at most 1 KiB of its body. The endpoint is a credential of
 * the subscription: nothing here logs it, and no error message names it. Body
 * cap: `WEBPUSH_MAX_BODY_BYTES` (default 8 KiB), declared and read.
 */
export const WEBPUSH_HOSTS = [
  "fcm.googleapis.com",
  "web.push.apple.com",
  "updates.push.services.mozilla.com",
];
const WEBPUSH_FORWARDED_HEADERS = [
  "authorization",
  "content-encoding",
  "content-type",
  "crypto-key",
  "encryption",
  "ttl",
  "urgency",
  "topic",
];
const DEFAULT_WEBPUSH_MAX_BODY_BYTES = 8 * 1024;
const WEBPUSH_RETURNED_BODY_BYTES = 1024;

/** The push endpoint as a URL, or null unless https on an exact allowed host, no port, no user-info. */
export function webPushTarget(raw: string | null): URL | null {
  if (!raw || raw.length > 2048) return null;
  // Judge the authority as written: the URL parser drops a default `:443`.
  const prefix = "https://";
  if (!raw.startsWith(prefix)) return null;
  const rest = raw.slice(prefix.length);
  const end = rest.search(/[/?#\\]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (!WEBPUSH_HOSTS.includes(authority)) return null;
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return null;
  }
  if (
    target.protocol !== "https:" || target.username || target.password || target.port ||
    !WEBPUSH_HOSTS.includes(target.hostname)
  ) {
    return null;
  }
  return target;
}

async function relayWebPush(request: Request, url: URL, env: EnvSource): Promise<Response> {
  if (request.method !== "POST") {
    return apiError(405, "Method not allowed.", "method_not_allowed");
  }
  const target = webPushTarget(url.searchParams.get("endpoint"));
  if (!target) {
    return apiError(400, "endpoint must be an allowed push service URL.", "invalid_endpoint");
  }
  const maxBodyBytes = positiveInt(
    env.get("WEBPUSH_MAX_BODY_BYTES"),
    DEFAULT_WEBPUSH_MAX_BODY_BYTES,
  );
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
  }
  const body = await readCapped(request, maxBodyBytes);
  if (body === "too_large") {
    return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
  }
  const headers = new Headers();
  for (const name of WEBPUSH_FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const timeoutMs = positiveInt(env.get("UPSTREAM_TIMEOUT_MS"), DEFAULT_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await fetch(target.href, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // Never the error's message: it may carry the endpoint.
    const timedOut = (err as Error).name === "TimeoutError";
    return apiError(
      timedOut ? 504 : 502,
      timedOut
        ? `Push service did not respond within ${timeoutMs}ms.`
        : "Push service unreachable.",
      timedOut ? "upstream_timeout" : "upstream_unreachable",
    );
  }
  // The marker: this status is the push service's own. Every answer of the
  // relay itself (a refusal, a timeout, an unknown path on an old relay)
  // lacks it, so the backend never drops a subscription on the relay's word.
  const out = new Headers({ "cache-control": "no-store", "x-webpush-upstream": "1" });
  const contentType = upstream.headers.get("content-type");
  if (contentType) out.set("content-type", contentType);
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) out.set("retry-after", retryAfter);
  const answer = await readCappedBody(upstream, WEBPUSH_RETURNED_BODY_BYTES);
  // A null-body status (204, 304) cannot carry even an empty buffer.
  const nullBody = upstream.status === 204 || upstream.status === 304 || upstream.status === 205;
  return new Response(nullBody ? null : answer, { status: upstream.status, headers: out });
}

/** At most `max` bytes of a response body; the rest is cancelled, never read. */
async function readCappedBody(response: Response, max: number): Promise<ArrayBuffer> {
  const out = new Uint8Array(max);
  let total = 0;
  if (!response.body) return new ArrayBuffer(0);
  const reader = response.body.getReader();
  try {
    while (total < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, max - total);
      out.set(value.subarray(0, take), total);
      total += take;
    }
  } catch {
    // A body that fails mid-read still answers with the status.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out.slice(0, total).buffer;
}

async function relayTelegram(request: Request, url: URL, env: EnvSource): Promise<Response> {
  const upstreamPath = resolveTelegramPath(url.pathname);
  if (!upstreamPath) {
    return apiError(404, "Not an allowed Telegram Bot API call.", "unknown_path");
  }
  if (request.method !== "POST" && request.method !== "GET") {
    return apiError(405, "Method not allowed.", "method_not_allowed");
  }
  const maxBodyBytes = positiveInt(
    env.get("TELEGRAM_MAX_BODY_BYTES"),
    DEFAULT_TELEGRAM_MAX_BODY_BYTES,
  );
  let body: ArrayBuffer | null = null;
  if (request.method === "POST") {
    body = await request.arrayBuffer();
    if (body.byteLength > maxBodyBytes) {
      return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
    }
  }
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);

  const timeoutMs = positiveInt(env.get("UPSTREAM_TIMEOUT_MS"), DEFAULT_TIMEOUT_MS);
  try {
    const upstream = await fetch(`${TELEGRAM_ORIGIN}${upstreamPath}${url.search}`, {
      method: request.method,
      headers,
      body: body && body.byteLength > 0 ? body : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Telegram answers small JSON; buffer it and pass the status through.
    return new Response(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    return apiError(
      502,
      `Telegram upstream failed: ${(err as Error).message}`,
      "upstream_unreachable",
    );
  }
}

/**
 * ── REALTIME (phone assistant) ───────────────────────────────────────────────
 *
 * The phone assistant (`server/crates/bk-voice/`) streams a live call to the
 * Realtime API over ONE long-lived WebSocket:
 *
 *   GET /v1/realtime?model=<m>  (Upgrade: websocket)  ──▶  wss://api.openai.com/v1/realtime?model=<m>
 *
 * Behind the same `x-proxy-secret`, the same `ALLOWED_MODELS` (read from the
 * `model` query parameter, since there is no body), and the same stance on the
 * key: it arrives in `Authorization` and is handed upstream as OpenAI's
 * `openai-insecure-api-key.<key>` subprotocol — the documented way to
 * authenticate a WebSocket without custom headers, which keeps this portable
 * across runtimes. Frames are relayed verbatim in both directions; nothing is
 * logged. `REALTIME_MAX_SECONDS` (default 1800) bounds a session that never
 * hangs up, so a stuck call cannot bill forever.
 */
const REALTIME_UPSTREAM = "wss://api.openai.com/v1/realtime";
const DEFAULT_REALTIME_MAX_SECONDS = 1800;

/** The two halves of a WebSocket the relay needs; real sockets and test fakes both fit. */
export interface RelaySocket {
  readyState: number;
  send(data: string | ArrayBuffer | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

export interface RealtimeDeps {
  upgrade(request: Request): { socket: RelaySocket; response: Response };
  connect(url: string, protocols: string[]): RelaySocket;
}

const OPEN = 1;

/** The bare key from `Authorization: Bearer <key>`, or null. */
export function bearerKey(header: string | null): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  return match ? match[1] : null;
}

/** Close codes 1005/1006/1015 are reserved for the runtime; never send them. */
function closeCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011;
}

export function relayRealtime(
  request: Request,
  url: URL,
  env: EnvSource,
  deps: RealtimeDeps,
): Response {
  if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
    return apiError(426, "This path only accepts a WebSocket upgrade.", "upgrade_required");
  }
  const key = bearerKey(request.headers.get("authorization"));
  if (!key) {
    return apiError(
      401,
      "Missing Authorization header. This proxy stores no API key; the caller must send it.",
      "missing_authorization",
      "invalid_request_error",
    );
  }
  const model = url.searchParams.get("model");
  if (!model) return apiError(400, "The model query parameter is required.", "missing_model");
  const allowedModels = parseAllowedModels(env.get("ALLOWED_MODELS"));
  if (!isModelAllowed(model, allowedModels)) {
    return apiError(403, `Model '${model}' is not allowed by this proxy.`, "model_not_allowed");
  }

  const { socket: client, response } = deps.upgrade(request);
  const upstream = deps.connect(`${REALTIME_UPSTREAM}${url.search}`, [
    "realtime",
    `openai-insecure-api-key.${key}`,
  ]);

  // The client may speak before upstream is open; hold those frames in order.
  const pending: (string | ArrayBuffer | Blob)[] = [];
  let closed = false;
  const maxMs = positiveInt(env.get("REALTIME_MAX_SECONDS"), DEFAULT_REALTIME_MAX_SECONDS) * 1000;
  const timer = setTimeout(() => shutdown(4000, "session time limit"), maxMs);

  function shutdown(code: number, reason: string) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const ws of [client, upstream]) {
      try {
        if (ws.readyState <= OPEN) ws.close(closeCode(code), reason.slice(0, 120));
      } catch { /* already gone */ }
    }
  }

  client.addEventListener("message", (event) => {
    const data = (event as MessageEvent).data;
    if (upstream.readyState === OPEN) upstream.send(data);
    else pending.push(data);
  });
  upstream.addEventListener("open", () => {
    for (const data of pending.splice(0)) upstream.send(data);
  });
  upstream.addEventListener("message", (event) => {
    if (client.readyState === OPEN) client.send((event as MessageEvent).data);
  });
  for (const [ws, side] of [[client, "client"], [upstream, "upstream"]] as const) {
    ws.addEventListener("close", (event) => {
      const { code, reason } = event as CloseEvent;
      shutdown(code, reason || `${side} closed`);
    });
    ws.addEventListener("error", () => shutdown(1011, `${side} error`));
  }

  return response;
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Request headers we relay upstream. An allowlist rather than a blocklist:
 * `host`, `x-proxy-secret`, `x-forwarded-*` and friends must never leak to
 * OpenAI, and hop-by-hop headers must not be re-sent.
 */
const FORWARDED_REQUEST_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "openai-organization",
  "openai-project",
  "openai-beta",
  "idempotency-key",
  "user-agent",
];

/**
 * Response headers we must NOT copy: the runtime already decoded the body, so
 * a stale `content-encoding`/`content-length` would make the client fail to
 * parse it, and hop-by-hop headers are meaningless on a new connection.
 */
const STRIPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

export interface EnvSource {
  get(key: string): string | undefined;
}

/** Constant-time string comparison, so the guard can't be probed by timing. */
export function safeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const left = enc.encode(a);
  const right = enc.encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

/** An OpenAI-shaped error body, so the backend's error handling still works. */
/**
 * Read the shared secret, treating unset/blank as unset.
 *
 * The guard **fails closed**. It used to be `if (secret && !safeEqual(...))`,
 * which meant a deploy that forgot the variable relayed for anyone who found
 * the hostname — and the deploy target is a public Deno Deploy URL. Refusing to
 * serve is strictly better than serving unauthenticated: the operator sees a
 * dead relay immediately, instead of an OpenAI bill later.
 */
export function configuredSecret(raw: string | undefined): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? raw : null;
}

const MISCONFIGURED_MESSAGE =
  "This relay is not configured: PROXY_SECRET is unset. It refuses to serve rather than " +
  "act as an open relay to api.openai.com.";

const UPSTREAM_MISCONFIGURED_MESSAGE =
  "This relay is not configured: OPENAI_UPSTREAM is not an https origin.";

export interface OpenAiUpstream {
  origin: string;
  /** Sent as `x-proxy-secret` when the upstream is another relay. */
  proxySecret: string | null;
}

/**
 * Where `/v1/*` is forwarded: api.openai.com, or the relay named by
 * OPENAI_UPSTREAM. `null` when OPENAI_UPSTREAM is set but is not an https
 * origin — the caller refuses rather than guess.
 */
export function openAiUpstream(env: EnvSource): OpenAiUpstream | null {
  const raw = env.get("OPENAI_UPSTREAM")?.trim();
  if (!raw) return { origin: UPSTREAM_ORIGIN, proxySecret: null };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  return {
    origin: parsed.origin,
    proxySecret: configuredSecret(env.get("OPENAI_UPSTREAM_PROXY_SECRET")) ??
      configuredSecret(env.get("PROXY_SECRET")),
  };
}

let warnedUnconfigured = false;

/** Loud once per instance rather than silent on every request. */
export function warnIfUnconfigured(env: EnvSource): boolean {
  const configured = configuredSecret(env.get("PROXY_SECRET")) !== null;
  if (!configured && !warnedUnconfigured) {
    warnedUnconfigured = true;
    console.error(`[bookora-openai-proxy] FATAL: ${MISCONFIGURED_MESSAGE}`);
  }
  return configured;
}

export function apiError(
  status: number,
  message: string,
  code: string,
  type = "proxy_error",
): Response {
  return Response.json(
    { error: { message, type, param: null, code } },
    { status, headers: { "cache-control": "no-store" } },
  );
}

/**
 * Forward the whole OpenAI path. We slice from the first `/v1/` segment, which
 * makes the same code correct on every host: Deno/Cloudflare see the path
 * verbatim (`/v1/chat/completions`), while Netlify may hand us `/ai/v1/...` or
 * `/.netlify/functions/proxy/v1/...` — all three contain `/v1/`.
 */
export function resolveUpstreamPath(pathname: string): string | null {
  const idx = pathname.indexOf("/v1/");
  if (idx === -1) return null;
  return pathname.slice(idx);
}

export function pickForwardedHeaders(source: Headers): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

export function parseAllowedModels(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0),
  );
}

/**
 * Whether `model` passes the allowlist. An empty allowlist allows everything.
 * Entries match exactly, except an entry ending in `*`, which matches any id
 * starting with the text before it — so `gpt-5*` admits dated snapshots and the
 * `-mini` variant without also admitting `gpt-4.1-mini`. The prefix is literal
 * text, not a family boundary (`gpt-5*` would also admit a future `gpt-50`), so
 * keep prefixes specific.
 */
export function isModelAllowed(model: string, allowed: Set<string>): boolean {
  if (allowed.size === 0) return true;
  for (const entry of allowed) {
    if (entry.endsWith("*")) {
      if (model.startsWith(entry.slice(0, -1))) return true;
    } else if (entry === model) {
      return true;
    }
  }
  return false;
}

export function isMultipart(contentType: string | null): boolean {
  return !!contentType && contentType.toLowerCase().includes("multipart/form-data");
}

/**
 * The `model` form field of a multipart body (audio transcription). Parses a
 * copy; the forwarded bytes are untouched. More than one `model` part is
 * ambiguous (upstream may read the other one), so it yields `null` and the
 * caller refuses it.
 */
const MP_MAX_HEADER_LINE = 8192;

/** `name`/`name*` values of one Content-Disposition value; null when unparseable. */
function dispositionNames(value: string): string[] | null {
  const names: string[] = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    // one parameter: key [= value] up to an unquoted ";"
    let j = i;
    let inQuote = false;
    let raw = "";
    while (j < n) {
      const c = value[j];
      if (inQuote) {
        if (c === "\\" && j + 1 < n) {
          raw += c + value[j + 1];
          j += 2;
          continue;
        }
        if (c === '"') inQuote = false;
      } else if (c === '"') inQuote = true;
      else if (c === ";") break;
      raw += c;
      j += 1;
    }
    if (inQuote) return null;
    const eq = raw.indexOf("=");
    if (eq >= 0) {
      const key = raw.slice(0, eq).trim().toLowerCase();
      let val = raw.slice(eq + 1).trim();
      if (key === "name" || key === "name*") {
        if (key === "name*") {
          const m = /^[^']*'[^']*'(.*)$/.exec(val);
          if (!m) return null;
          try {
            val = decodeURIComponent(m[1]);
          } catch {
            return null;
          }
        } else if (val.startsWith('"')) {
          if (val.length < 2 || !val.endsWith('"')) return null;
          val = val.slice(1, -1).replace(/\\(.)/g, "$1");
        }
        names.push(val.trim().toLowerCase());
      }
    }
    i = j + 1;
  }
  return names;
}

function extractMultipartModel(bodyBytes: BufferSource, contentType: string | null): string | null {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || "");
  const boundary = m && (m[1] ?? m[2]);
  if (!boundary) return null;
  const view = ArrayBuffer.isView(bodyBytes)
    ? new Uint8Array(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength)
    : new Uint8Array(bodyBytes as ArrayBuffer);
  const text = new TextDecoder("latin1").decode(view);
  const delim = "--" + boundary;
  const nextDelim = "\r\n" + delim;
  // Delimiters only count at the body start or right after CRLF; the
  // preamble and everything after the closing `--B--` are ignored.
  let pos = text.startsWith(delim) ? 0 : text.indexOf(nextDelim) + 2;
  if (pos < 2 && !text.startsWith(delim)) return null;
  let found: string | null = null;
  let count = 0;
  for (;;) {
    let p = pos + delim.length;
    if (text.startsWith("--", p)) break; // closing delimiter
    const eol = text.indexOf("\r\n", p);
    if (eol < 0 || !/^[ \t]*$/.test(text.slice(p, Math.min(eol, p + 64)))) return null;
    p = eol + 2;
    let headers: string;
    let bodyStart: number;
    if (text.startsWith("\r\n", p)) {
      headers = "";
      bodyStart = p + 2;
    } else {
      const he = text.indexOf("\r\n\r\n", p);
      if (he < 0) return null;
      headers = text.slice(p, he);
      bodyStart = he + 4;
    }
    const end = text.indexOf(nextDelim, bodyStart - 2 >= p ? bodyStart - 2 : bodyStart);
    if (end < 0) return null; // no closing delimiter: refuse
    let partNames: string[] = [];
    if (headers) {
      for (const line of headers.split("\r\n")) {
        if (line.length > MP_MAX_HEADER_LINE) return null;
        if (line[0] === " " || line[0] === "\t") return null; // folded header
        const colon = line.indexOf(":");
        if (colon < 0) return null;
        if (line.slice(0, colon).trim().toLowerCase() !== "content-disposition") continue;
        const names = dispositionNames(line.slice(colon + 1));
        if (!names) return null;
        partNames = partNames.concat(names);
      }
    }
    if (partNames.length > 1) return null; // which `name` wins is parser-specific
    if (partNames[0] === "model") {
      count += 1;
      found = text.slice(bodyStart, end).trim();
    }
    pos = end + 2;
  }
  return count === 1 && found ? found : null;
}

/**
 * When an allowlist is configured, read the `model` field out of a JSON body.
 * Returns the model name, or `null` when the body carries none (embeddings via
 * form data, `/v1/models`, a background poll `GET /v1/responses/{id}`, its
 * body-less `POST …/cancel`) — those are let through untouched.
 */
export function extractModel(
  bodyBytes: BufferSource | null,
  contentType: string | null,
): string | null {
  if (!bodyBytes || bodyBytes.byteLength === 0) return null;
  if (isMultipart(contentType)) return extractMultipartModel(bodyBytes, contentType);
  if (!contentType || !contentType.toLowerCase().includes("json")) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
    const model = parsed?.model;
    return typeof model === "string" ? model : null;
  } catch {
    return null;
  }
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const INDEX_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex">
<title>Bookora OpenAI relay</title></head>
<body style="font:15px/1.6 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">
<h1>Bookora OpenAI relay</h1>
<p>Forwards <code>/v1/*</code> to <code>api.openai.com</code>. No UI, no stored keys.</p>
<p>Health check: <code>/healthz</code></p>
</body></html>`;

const denoRealtimeDeps: RealtimeDeps = {
  upgrade: (request) => Deno.upgradeWebSocket(request),
  connect: (url, protocols) => new WebSocket(url, protocols),
};

export async function handleRequest(
  request: Request,
  env: EnvSource,
  realtimeDeps: RealtimeDeps = denoRealtimeDeps,
): Promise<Response> {
  const url = new URL(request.url);

  // Unauthenticated, cheap, and never touches upstream — safe for uptime pings.
  if (url.pathname === "/" || url.pathname === "/index.html") {
    return new Response(INDEX_HTML, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }

  const secret = configuredSecret(env.get("PROXY_SECRET"));
  if (secret === null) warnIfUnconfigured(env);

  // The health check is the deployment's own alarm: it must not answer "ok"
  // while the guard is disabled, or the misconfiguration stays invisible.
  const openAi = openAiUpstream(env);
  if (url.pathname === "/healthz") {
    if (secret === null || openAi === null) {
      const error = secret === null ? MISCONFIGURED_MESSAGE : UPSTREAM_MISCONFIGURED_MESSAGE;
      return Response.json(
        { status: "misconfigured", upstream: openAi?.origin ?? UPSTREAM_ORIGIN, error },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json({ status: "ok", upstream: openAi.origin });
  }

  if (secret === null) {
    return apiError(503, MISCONFIGURED_MESSAGE, "proxy_not_configured");
  }
  if (!safeEqual(request.headers.get("x-proxy-secret"), secret)) {
    return apiError(403, "Forbidden: missing or invalid x-proxy-secret.", "invalid_proxy_secret");
  }

  if (url.pathname.startsWith("/telegram/")) {
    return relayTelegram(request, url, env);
  }
  // Before the `/v1/` fall-through: `/zernio/api/v1/…` contains `/v1/` too.
  if (url.pathname.startsWith("/zernio/")) {
    return relayZernio(request, url, env);
  }
  // Before the `/v1/` fall-through: `/fcm/v1/…` contains `/v1/` too. Loose on
  // purpose: any `fcm` segment, any case, any slashes (`//fcm/…` is what a base
  // URL ending in `/` makes) lands in relayFcm, whose exact patterns 404 the
  // variant, so a Google bearer token never reaches api.openai.com.
  if (/(^|\/)fcm(\/|$)/i.test(url.pathname)) return relayFcm(request, url, env);
  if (url.pathname === "/fetch") {
    return relayFetch(request, url, env);
  }
  if (url.pathname === "/webpush") {
    return relayWebPush(request, url, env);
  }

  const upstreamPath = resolveUpstreamPath(url.pathname);
  if (!upstreamPath) {
    return apiError(404, "Not an OpenAI API path — expected /v1/...", "unknown_path");
  }
  if (openAi === null) {
    return apiError(503, UPSTREAM_MISCONFIGURED_MESSAGE, "proxy_not_configured");
  }
  if (upstreamPath === "/v1/realtime") {
    if (openAi.origin !== UPSTREAM_ORIGIN) {
      return apiError(
        501,
        "Realtime is not relayed through OPENAI_UPSTREAM; connect to OpenAI directly.",
        "realtime_not_relayed",
      );
    }
    return relayRealtime(request, url, env, realtimeDeps);
  }

  if (!request.headers.get("authorization")) {
    return apiError(
      401,
      "Missing Authorization header. This proxy stores no API key; the caller must send it.",
      "missing_authorization",
      "invalid_request_error",
    );
  }

  const maxBodyBytes = positiveInt(env.get("MAX_BODY_BYTES"), DEFAULT_MAX_BODY_BYTES);
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
    return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
  }

  let bodyBytes: ArrayBuffer | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    // Raw bytes — `.text()` would corrupt multipart/binary uploads.
    bodyBytes = await request.arrayBuffer();
    if (bodyBytes.byteLength > maxBodyBytes) {
      return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, "payload_too_large");
    }
  }

  const allowedModels = parseAllowedModels(env.get("ALLOWED_MODELS"));
  if (allowedModels.size > 0) {
    const contentType = request.headers.get("content-type");
    const model = extractModel(bodyBytes, contentType);
    // A multipart body is never "no model": the field is the only thing
    // naming it, so a missing/ambiguous one is refused rather than passed.
    if (isMultipart(contentType) && bodyBytes && bodyBytes.byteLength > 0 && !model) {
      return apiError(
        403,
        "Multipart body must carry exactly one model field.",
        "model_not_allowed",
      );
    }
    if (model && !isModelAllowed(model, allowedModels)) {
      return apiError(
        403,
        `Model '${model}' is not allowed by this proxy.`,
        "model_not_allowed",
      );
    }
  }

  const target = `${openAi.origin}${upstreamPath}${url.search}`;
  const forwarded = pickForwardedHeaders(request.headers);
  if (openAi.proxySecret !== null) forwarded.set("x-proxy-secret", openAi.proxySecret);
  const init: RequestInit = {
    method: request.method,
    headers: forwarded,
    redirect: "manual",
  };
  if (bodyBytes && bodyBytes.byteLength > 0) init.body = bodyBytes;

  const timeoutMs = positiveInt(env.get("UPSTREAM_TIMEOUT_MS"), DEFAULT_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  init.signal = controller.signal;

  let upstream: Response;
  try {
    upstream = await fetch(target, init);
  } catch (err) {
    clearTimeout(timer);
    const aborted = controller.signal.aborted;
    return apiError(
      aborted ? 504 : 502,
      aborted
        ? `Upstream did not respond within ${timeoutMs}ms.`
        : `Upstream request failed: ${(err as Error).message}`,
      aborted ? "upstream_timeout" : "upstream_unreachable",
    );
  }
  // Headers are in — stop the clock so a long streaming generation is never
  // truncated by the connect timeout.
  clearTimeout(timer);

  const headers = new Headers();
  for (const [name, value] of upstream.headers) {
    if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) headers.set(name, value);
  }
  // Never buffer or transform: SSE must reach the backend chunk by chunk.
  headers.set("cache-control", "no-cache, no-transform");
  headers.set("x-accel-buffering", "no");

  // `upstream.body` is a ReadableStream and is passed straight through.
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

if (import.meta.main) {
  // Fail loudly at startup rather than silently on every request.
  warnIfUnconfigured(Deno.env);
  Deno.serve((request) => handleRequest(request, Deno.env));
}

/**
 * NOT DEPLOYED. The Cloudflare relay in production is `cloudflare/worker.ts`,
 * which runs the Deno relay's own `handleRequest`; this older single-file copy
 * lacks the Telegram, Zernio, /fetch, /webpush and realtime routes.
 *
 * Cloudflare Worker build of the Bookora OpenAI relay (single file).
 *
 * Functionally identical to `deno/main.ts`. Deploy with `wrangler deploy`, or
 * paste into the dashboard's "Quick edit". `*.workers.dev` is filtered in Iran,
 * so this MUST be routed on a custom domain (e.g. `ai.bookora.net`).
 *
 * Secrets / vars (`wrangler secret put …`):
 *   PROXY_SECRET (REQUIRED — the guard fails closed; without it every request is
 *   refused with 503 and /healthz reports `misconfigured`, because a relay that
 *   serves without a secret is an open relay to api.openai.com on our hostname),
 *   ALLOWED_MODELS (exact ids or `prefix*`; must list both the primary and the
 *   fallback model, e.g. `gpt-6.1-sol,gpt-5*,gpt-4.1,gpt-image-1,text-embedding-3-small`), MAX_BODY_BYTES, UPSTREAM_TIMEOUT_MS
 *   (time to response HEADERS only, default 120000).
 *
 * The backend uses the Responses API in background mode — `POST /v1/responses`,
 * then polls `GET /v1/responses/{id}` and may `POST /v1/responses/{id}/cancel` —
 * so every exchange is short. Any `/v1/*` path and method is forwarded as-is.
 *
 * No OpenAI key lives here: it arrives in the `Authorization` header from the
 * backend on every request and is forwarded untouched.
 */
const UPSTREAM_ORIGIN = 'https://api.openai.com';

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 120_000;

const FORWARDED_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'accept',
  'openai-organization',
  'openai-project',
  'openai-beta',
  'idempotency-key',
  'user-agent',
];

const STRIPPED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

/** Constant-time string comparison, so the guard can't be probed by timing. */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const left = enc.encode(a);
  const right = enc.encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Read the shared secret, treating unset/blank as unset.
 *
 * The guard **fails closed**. It used to be `if (env.PROXY_SECRET && !safeEqual(...))`,
 * which meant a deploy that forgot the variable relayed for anyone who found the
 * hostname. Refusing to serve is strictly better than serving unauthenticated:
 * the operator sees a dead relay immediately, instead of an OpenAI bill later.
 */
export function configuredSecret(raw) {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : null;
}

const MISCONFIGURED_MESSAGE =
  'This relay is not configured: PROXY_SECRET is unset. It refuses to serve rather than ' +
  'act as an open relay to api.openai.com.';

let warnedUnconfigured = false;

/** Loud once per instance rather than silent on every request. */
export function warnIfUnconfigured(env) {
  const configured = configuredSecret(env?.PROXY_SECRET) !== null;
  if (!configured && !warnedUnconfigured) {
    warnedUnconfigured = true;
    console.error(`[bookora-openai-proxy] FATAL: ${MISCONFIGURED_MESSAGE}`);
  }
  return configured;
}

/** An OpenAI-shaped error body, so the backend's error handling still works. */
export function apiError(status, message, code, type = 'proxy_error') {
  return Response.json(
    { error: { message, type, param: null, code } },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

/** Forward the whole OpenAI path, sliced from the first `/v1/` segment. */
export function resolveUpstreamPath(pathname) {
  const idx = pathname.indexOf('/v1/');
  if (idx === -1) return null;
  return pathname.slice(idx);
}

export function pickForwardedHeaders(source) {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

export function parseAllowedModels(raw) {
  if (!raw) return new Set();
  return new Set(raw.split(',').map((entry) => entry.trim()).filter(Boolean));
}

/**
 * Whether `model` passes the allowlist. An empty allowlist allows everything.
 * Entries match exactly, except an entry ending in `*`, which matches any id
 * starting with the text before it — so `gpt-5*` admits dated snapshots and the
 * `-mini` variant without also admitting `gpt-4.1-mini`. The prefix is literal,
 * so keep it specific.
 */
export function isModelAllowed(model, allowed) {
  if (allowed.size === 0) return true;
  for (const entry of allowed) {
    if (entry.endsWith('*')) {
      if (model.startsWith(entry.slice(0, -1))) return true;
    } else if (entry === model) {
      return true;
    }
  }
  return false;
}

export function isMultipart(contentType) {
  return !!contentType && contentType.toLowerCase().includes('multipart/form-data');
}

/**
 * The `model` form field of a multipart body (audio transcription). Parses a
 * copy; the forwarded bytes are untouched. More than one `model` part is
 * ambiguous (upstream may read the other one), so it yields `null` and the
 * caller refuses it.
 */
const MP_MAX_HEADER_LINE = 8192;

/** `name`/`name*` values of one Content-Disposition value; null when unparseable. */
function dispositionNames(value) {
  const names = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    // one parameter: key [= value] up to an unquoted ';'
    let j = i;
    let inQuote = false;
    let raw = '';
    while (j < n) {
      const c = value[j];
      if (inQuote) {
        if (c === '\\' && j + 1 < n) { raw += c + value[j + 1]; j += 2; continue; }
        if (c === '"') inQuote = false;
      } else if (c === '"') inQuote = true;
      else if (c === ';') break;
      raw += c;
      j += 1;
    }
    if (inQuote) return null;
    const eq = raw.indexOf('=');
    if (eq >= 0) {
      const key = raw.slice(0, eq).trim().toLowerCase();
      let val = raw.slice(eq + 1).trim();
      if (key === 'name' || key === 'name*') {
        if (key === 'name*') {
          const m = /^[^']*'[^']*'(.*)$/.exec(val);
          if (!m) return null;
          try { val = decodeURIComponent(m[1]); } catch { return null; }
        } else if (val.startsWith('"')) {
          if (val.length < 2 || !val.endsWith('"')) return null;
          val = val.slice(1, -1).replace(/\\(.)/g, '$1');
        }
        names.push(val.trim().toLowerCase());
      }
    }
    i = j + 1;
  }
  return names;
}

function extractMultipartModel(bodyBytes, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  const boundary = m && (m[1] ?? m[2]);
  if (!boundary) return null;
  const view = ArrayBuffer.isView(bodyBytes)
    ? new Uint8Array(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength)
    : new Uint8Array(bodyBytes);
  const text = new TextDecoder('latin1').decode(view);
  const delim = '--' + boundary;
  const nextDelim = '\r\n' + delim;
  // Delimiters only count at the body start or right after CRLF; the
  // preamble and everything after the closing `--B--` are ignored.
  let pos = text.startsWith(delim) ? 0 : text.indexOf(nextDelim) + 2;
  if (pos < 2 && !text.startsWith(delim)) return null;
  let found = null;
  let count = 0;
  for (;;) {
    let p = pos + delim.length;
    if (text.startsWith('--', p)) break; // closing delimiter
    const eol = text.indexOf('\r\n', p);
    if (eol < 0 || !/^[ \t]*$/.test(text.slice(p, Math.min(eol, p + 64)))) return null;
    p = eol + 2;
    let headers;
    let bodyStart;
    if (text.startsWith('\r\n', p)) {
      headers = '';
      bodyStart = p + 2;
    } else {
      const he = text.indexOf('\r\n\r\n', p);
      if (he < 0) return null;
      headers = text.slice(p, he);
      bodyStart = he + 4;
    }
    const end = text.indexOf(nextDelim, bodyStart - 2 >= p ? bodyStart - 2 : bodyStart);
    if (end < 0) return null; // no closing delimiter: refuse
    let partNames = [];
    if (headers) {
      for (const line of headers.split('\r\n')) {
        if (line.length > MP_MAX_HEADER_LINE) return null;
        if (line[0] === ' ' || line[0] === '\t') return null; // folded header
        const colon = line.indexOf(':');
        if (colon < 0) return null;
        if (line.slice(0, colon).trim().toLowerCase() !== 'content-disposition') continue;
        const names = dispositionNames(line.slice(colon + 1));
        if (!names) return null;
        partNames = partNames.concat(names);
      }
    }
    if (partNames.length > 1) return null; // which `name` wins is parser-specific
    if (partNames[0] === 'model') {
      count += 1;
      found = text.slice(bodyStart, end).trim();
    }
    pos = end + 2;
  }
  return count === 1 && found ? found : null;
}

/**
 * Read `model` out of a JSON body, or `null` when there is none (`/v1/models`,
 * a background poll `GET /v1/responses/{id}`, its body-less `POST …/cancel`) —
 * those are let through untouched.
 */
export function extractModel(bodyBytes, contentType) {
  if (!bodyBytes || bodyBytes.byteLength === 0) return null;
  if (isMultipart(contentType)) return extractMultipartModel(bodyBytes, contentType);
  if (!contentType || !contentType.toLowerCase().includes('json')) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
    return typeof parsed?.model === 'string' ? parsed.model : null;
  } catch {
    return null;
  }
}

function positiveInt(raw, fallback) {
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

export async function handleRequest(request, env) {
  const url = new URL(request.url);

  if (url.pathname === '/' || url.pathname === '/index.html') {
    return new Response(INDEX_HTML, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }

  const secret = configuredSecret(env?.PROXY_SECRET);
  if (secret === null) warnIfUnconfigured(env);

  // The health check is the deployment's own alarm: it must not answer "ok"
  // while the guard is disabled, or the misconfiguration stays invisible.
  if (url.pathname === '/healthz') {
    return secret === null
      ? Response.json(
          { status: 'misconfigured', upstream: UPSTREAM_ORIGIN, error: MISCONFIGURED_MESSAGE },
          { status: 503, headers: { 'cache-control': 'no-store' } },
        )
      : Response.json({ status: 'ok', upstream: UPSTREAM_ORIGIN });
  }

  if (secret === null) {
    return apiError(503, MISCONFIGURED_MESSAGE, 'proxy_not_configured');
  }
  if (!safeEqual(request.headers.get('x-proxy-secret'), secret)) {
    return apiError(403, 'Forbidden: missing or invalid x-proxy-secret.', 'invalid_proxy_secret');
  }

  const upstreamPath = resolveUpstreamPath(url.pathname);
  if (!upstreamPath) {
    return apiError(404, 'Not an OpenAI API path — expected /v1/...', 'unknown_path');
  }

  if (!request.headers.get('authorization')) {
    return apiError(
      401,
      'Missing Authorization header. This proxy stores no API key; the caller must send it.',
      'missing_authorization',
      'invalid_request_error',
    );
  }

  const maxBodyBytes = positiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
    return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, 'payload_too_large');
  }

  let bodyBytes = null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    // Raw bytes — `.text()` would corrupt multipart/binary uploads.
    bodyBytes = await request.arrayBuffer();
    if (bodyBytes.byteLength > maxBodyBytes) {
      return apiError(413, `Request body exceeds ${maxBodyBytes} bytes.`, 'payload_too_large');
    }
  }

  const allowedModels = parseAllowedModels(env.ALLOWED_MODELS);
  if (allowedModels.size > 0) {
    const contentType = request.headers.get('content-type');
    const model = extractModel(bodyBytes, contentType);
    // A multipart body is never "no model": the field is the only thing
    // naming it, so a missing/ambiguous one is refused rather than passed.
    if (isMultipart(contentType) && bodyBytes && bodyBytes.byteLength > 0 && !model) {
      return apiError(403, 'Multipart body must carry exactly one model field.', 'model_not_allowed');
    }
    if (model && !isModelAllowed(model, allowedModels)) {
      return apiError(403, `Model '${model}' is not allowed by this proxy.`, 'model_not_allowed');
    }
  }

  const target = `${UPSTREAM_ORIGIN}${upstreamPath}${url.search}`;
  const init = {
    method: request.method,
    headers: pickForwardedHeaders(request.headers),
    redirect: 'manual',
  };
  if (bodyBytes && bodyBytes.byteLength > 0) init.body = bodyBytes;

  const timeoutMs = positiveInt(env.UPSTREAM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  init.signal = controller.signal;

  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch (err) {
    clearTimeout(timer);
    const aborted = controller.signal.aborted;
    return apiError(
      aborted ? 504 : 502,
      aborted
        ? `Upstream did not respond within ${timeoutMs}ms.`
        : `Upstream request failed: ${err.message}`,
      aborted ? 'upstream_timeout' : 'upstream_unreachable',
    );
  }
  // Headers are in — stop the clock so a long stream is never truncated.
  clearTimeout(timer);

  const headers = new Headers();
  for (const [name, value] of upstream.headers) {
    if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) headers.set(name, value);
  }
  headers.set('cache-control', 'no-cache, no-transform');
  headers.set('x-accel-buffering', 'no');

  // `upstream.body` is a ReadableStream and is passed straight through, so SSE
  // chunks reach the backend as they are produced.
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export default {
  fetch: handleRequest,
};

# OpenAI API relay

A tiny, transparent relay to `https://api.openai.com`. Bookora's API server runs
on an **Iranian VPS that cannot reach OpenAI** — filtered on the way out, and
geo-blocked by OpenAI on the way in. This proxy, hosted abroad on a free
platform, sits in the middle:

```
backend (Iran VPS) ──HTTPS──▶ this proxy (abroad) ──HTTPS──▶ api.openai.com
```

It forwards the whole `/v1/...` path straight through, preserves status codes and
OpenAI's error JSON verbatim, and **streams SSE responses back untouched** so
`stream: true` works end to end.

**No API key is stored here.** The key travels in the `Authorization` header on
every request, from the backend, and is forwarded as-is — exactly the way the
sibling Telegram proxy forwards the bot token in the URL. A request that arrives
without an `Authorization` header is rejected with 401; the proxy has nothing to
fall back on, by design. Compromising the proxy host does not leak the key,
because the key is never written to its disk or its env.

Used by `server/domains/d-content/src/generation/` (the AI blog pipeline) and the
procedure-encyclopedia / landing-page copy generators, and — since the photo
import («ثبت اطلاعات از روی عکس», `server/domains/d-ai-import/`) — for vision reads of
photographed clinic records: a background `POST /v1/responses` on `gpt-5-mini`
(fallback `gpt-4.1`) carrying the page as `input_image` data URLs, kept under
1.9 MB, then `DELETE /v1/responses/{id}` straight after the read. Those calls DO
carry patient data; they need no relay change (the default 2 MiB cap and a
`gpt-6.1-sol,gpt-5*,gpt-4.1,gpt-image-2,text-embedding-3-small,gpt-4o-transcribe,gpt-4o-mini-transcribe,gpt-transcribe*` allowlist already admit them), and the Node and Deno suites pin
that (`DELETE` forwarding, a ~1.9 MB image body, and the 413 just past 2 MiB).

---

## Production routing (since 2026-11-30)

```
backend ──▶ api.openai.com                                    (first, direct)
   └─ only if that never connected, or OpenAI refused by country:
backend ──▶ ai.bookoracloud.ir (Cloudflare) ──▶ Deno relay ──▶ api.openai.com
```

- **Direct first.** The VPS reaches `api.openai.com` again; the server's
  `OpenAiRoute` (`server/crates/bk-http/src/openai_route.rs`) sends every call there and re-sends it once
  through the relay only when it certainly never reached OpenAI.
- **Cloudflare** (`cloudflare/worker.ts` + `wrangler.toml`, Worker `bookora-relay`,
  custom domain `ai.bookoracloud.ir`) runs this folder's Deno `handleRequest` —
  one implementation, two platforms. A Worker's own call to `api.openai.com`
  carries the visitor's country and OpenAI refuses it (`unsupported_country_region_territory`,
  even with the Worker placed in a US region), so its `/v1/*` is handed to the
  Deno relay through `OPENAI_UPSTREAM` (a `[vars]` entry), with `x-proxy-secret`.
  Telegram, Zernio, `/fetch` and `/webpush` are served by the Worker itself.
  Realtime is not chained (the phone assistant connects to OpenAI directly).
- **Deno** stays the relay OpenAI accepts. The VPS itself cannot reach it: since
  2026-11-28 ArvanCloud drops every data packet to `69.67.170.170` after the TCP
  handshake (a home connection in Iran reaches it fine).
- Deploy the Worker from `cloudflare/`: `npx wrangler deploy`; secrets
  `PROXY_SECRET` (= the backend's `OPENAI_PROXY_SECRET`) and `ALLOWED_MODELS`
  with `npx wrangler secret put`. `wrangler whoami` must name the owner's account.

## ⚠️ Pick a host that's actually reachable from Iran

The relay only works if the Iran VPS can reach it. Based on current (2025–2026)
reports from Iranian networks:

| Host | Reachable from Iran? | Notes |
|------|----------------------|-------|
| **Deno Deploy** (`deno.dev`) | ✅ **Best** | No filtering reports; GitHub signup (no card → sidesteps sanctions). Streams fine. A hard ~120s request cutoff was observed on a sibling project, which background polling sidesteps (see below). **Recommended.** |
| Cloudflare Worker | ⚠️ only on a **custom domain** | `*.workers.dev` is filtered in Iran since 2023; free-Worker limits tightened in 2025. Streaming works. |
| Netlify | ❌ risky | Documented "not accessible from Iran" reports. Synchronous functions time out at ~10s — too short for a synchronous generation, but enough for background create/poll/cancel. Fallback only. |
| Vercel | ❌ | OFAC-blocks Iranian signup. |

**The single biggest reliability lever is a custom domain.** Front whichever host
you pick with a subdomain of your own domain — `ai.bookora.net` — so the VPS
connects to a clean, un-blocklisted hostname instead of a filtered `*.deno.dev` /
`*.workers.dev` / `*.netlify.app`. Point a CNAME at the host, add the domain in
the host's dashboard, and use that hostname everywhere below.

This folder ships three deploy targets — `deno/main.ts` (recommended),
`worker.js` (Cloudflare), and `netlify/functions/proxy.mjs` — all functionally
identical.

---

## Where this lives

The proxy is the one piece of Bookora that must sit **outside** Iran, and Deno
Deploy builds from GitHub — so it is published to a second repository with this
folder at the root:

| | |
|---|---|
| Monorepo (source of truth) | `gitlab.com/bookora/bookora` → `openai-proxy/` |
| Deploy repo (Deno Deploy watches this) | `github.com/raegartargarian/bookora-op` → root |

Edit here, in the monorepo. The deploy repo is a `git subtree` split, never a
place to commit into directly — hand-edits there will collide with the next
split. To publish a change, from the repo root:

```bash
git subtree push --prefix=openai-proxy proxy main
```

`proxy` is the GitHub remote (`git@github.com:raegartargarian/bookora-op.git`).
Because the split is derived from monorepo history, the same commits reproduce
byte-for-byte every time, and the push stays a fast-forward.

Paths shift by one level across the boundary: `openai-proxy/deno/main.ts` here
is `deno/main.ts` in the deploy repo, which is the entrypoint Deno Deploy wants.

---

## Option A — Deno Deploy (recommended)

### Live deployment

| | |
|---|---|
| Org / app | `raegartargarian` / `bookora-op` |
| URL | `https://bookora-op.raegartargarian.deno.net` |
| Region | `eu` |
| Console | <https://console.deno.com/raegartargarian/bookora-op> |

Verified end to end after deploy: missing `x-proxy-secret` → 403, missing
`Authorization` → 401, `GET /v1/models` → 200 with 125 models, `POST
/v1/chat/completions` on `gpt-4.1-mini` → 200, and a model off the allowlist →
403 `model_not_allowed`.

### Deploy

Use the **`deno deploy` subcommand**, not classic `deployctl`. Deno Deploy's
current platform issues `ddp_` tokens that `deployctl` 1.13 rejects with «the
bearer token is invalid» — the same token authenticates fine against the new
CLI. `deno deploy whoami --json` tells you which account you are on.

```bash
cd openai-proxy/deno
deno deploy --org raegartargarian --app bookora-op --prod --json --non-interactive
```

The app was created with:

```bash
deno deploy create --json --non-interactive --org raegartargarian \
  --app bookora-op --source local --entrypoint main.ts --region eu
```

`--source local` uploads this directory, so a deploy does **not** wait on the
GitHub repo. Push-to-deploy from `github.com/raegartargarian/bookora-op` can be
wired in the console instead; either way the entrypoint is `main.ts` relative to
the app directory.

### A custom domain is required for production, not cosmetic

`deno.net` did **not** resolve on the dev machine's resolver during deploy —
`dig` returned an empty answer, while `8.8.8.8` resolved the same name to
`69.67.170.170`, and a request forced to that IP completed a TLS handshake and
returned 200 in ~0.4 s. So the name is blocked at the DNS layer while the
address itself is reachable.

That is the failure mode `ai.bookora.net` exists to avoid: a CNAME under a domain
we control resolves through our own DNS and never asks a resolver about
`deno.net`. **Add the custom domain in the console and point `ai.bookora.net` at
it before the VPS depends on this**, then set `OPENAI_BASE_URL` to
`https://ai.bookora.net/v1`. Until then the backend is pointed at the raw
`.deno.net` hostname, which resolves from some networks and not others.

### Env vars (Project → Settings → Environment Variables)

| Var | Required | Meaning |
|---|---|---|
| `PROXY_SECRET` | **yes — the guard fails closed** | Shared guard. Must match `OPENAI_PROXY_SECRET` on the backend. Sent as the `x-proxy-secret` header. If it is unset or blank the relay refuses every request with **503 `proxy_not_configured`**, logs `[bookora-openai-proxy] FATAL` once, and `/healthz` answers **503 `misconfigured`** — it never serves unauthenticated. Serving without it would be an open, anonymising relay to `api.openai.com` on our hostname, at a public URL. |
| `ALLOWED_MODELS` | no | Comma-separated model allowlist, e.g. `gpt-6.1-sol,gpt-5*,gpt-4.1,gpt-image-2,text-embedding-3-small,gpt-transcribe*,gpt-4o-mini-tts`. Each entry is an exact id, or a prefix ending in `*` (`gpt-5*` matches `gpt-5`, `gpt-5-mini`, `gpt-5-2025-08-07`, but never `gpt-4.1-mini`). When set, a JSON body, or a `multipart/form-data` body's `model` field (audio transcription), that is not admitted gets 403 `model_not_allowed` (a multipart body with no, or more than one, `model` field is refused too); requests with no JSON body or no `model` (polls, cancels, `/v1/models`) pass. **List both the backend's `OPENAI_MODEL` and `OPENAI_FALLBACK_MODEL`**, or the fallback is refused; the cycle chat's `CYCLE_ASK_MODEL` and `CYCLE_ASK_FALLBACK_MODEL` (default `gpt-5-mini`, `gpt-4.1`) must pass it too, on the Worker AND Deno. Leave unset to allow every model. |
| `MAX_BODY_BYTES` | no | Request-body cap, default `2097152` (2 MiB). Over the cap → 413. |
| `UPSTREAM_TIMEOUT_MS` | no | How long to wait for OpenAI's **response headers**, default `120000` (Deno, Cloudflare) / `9000` (Netlify). The timer is cleared the moment headers arrive, so a long streaming generation is never truncated. Background create/poll/cancel answer in seconds; the 120s default only covers the backend's synchronous fallback. |

Generate the secret with `openssl rand -hex 32`.

The backend defaults to `OPENAI_MODEL=gpt-6.1-sol` with
`OPENAI_FALLBACK_MODEL=gpt-4.1`. Add `gpt-6.1-sol` to the deployed relay allowlist
**before** switching the VPS, preserving its other allowed models. The example
below also admits legacy content/vision calls, image generation and embeddings.
An older relay allowlist may silently send new content through the fallback;
confirm the returned model when checking deployment. See the owner checklist
under *Responses API + background polling*.

```bash
deno deploy env add --secret PROXY_SECRET "$(openssl rand -hex 32)" \
  --org raegartargarian --app bookora-op
deno deploy env add ALLOWED_MODELS 'gpt-6.1-sol,gpt-5*,gpt-4.1,gpt-image-1,text-embedding-3-small,gpt-4o-transcribe,gpt-4o-mini-transcribe,gpt-transcribe*,gpt-4o-mini-tts' \
  --org raegartargarian --app bookora-op
deno deploy env list --org raegartargarian --app bookora-op
```

Env changes apply to the running revision — the deploy that set `PROXY_SECRET`
started returning 403 for unauthenticated calls without a rebuild.

**The patient app's narration** (story pages, ritual steps) is made in the console
with the text-to-speech model `PATIENT_CONTENT_TTS_MODEL` (default `gpt-4o-mini-tts`)
through `POST /v1/audio/speech` — a JSON body, so its `model` is checked like any
other. Until `ALLOWED_MODELS` admits it the relay answers 403 `model_not_allowed`
and the console's «ساخت صدا» answers 503 `PATIENT_CONTENT_TTS_UNAVAILABLE`. Add it
(the lists above already do) and redeploy the relay; check by generating one
voice from the console against the relay URL.

### Test

```bash
curl -sS https://ai.bookora.net/v1/chat/completions \
  -H "x-proxy-secret: $OPENAI_PROXY_SECRET" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-4.1-mini","messages":[{"role":"user","content":"سلام"}]}'
```

Streaming (you should see `data:` chunks arrive one by one, not all at once):

```bash
curl -N -sS https://ai.bookora.net/v1/chat/completions \
  -H "x-proxy-secret: $OPENAI_PROXY_SECRET" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-4.1-mini","stream":true,"messages":[{"role":"user","content":"یک جمله بنویس"}]}'
```

Background mode, the way the backend calls it (create, then poll by id):

```bash
ID=$(curl -sS https://ai.bookora.net/v1/responses \
  -H "x-proxy-secret: $OPENAI_PROXY_SECRET" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6.1-sol","input":"یک جمله بنویس","background":true,"store":true}' | jq -r .id)
curl -sS "https://ai.bookora.net/v1/responses/$ID" \
  -H "x-proxy-secret: $OPENAI_PROXY_SECRET" \
  -H "Authorization: Bearer $OPENAI_API_KEY" | jq '{status, output_text}'
```

Liveness, no secret needed: `curl https://ai.bookora.net/healthz` → `{"status":"ok",…}`.
It is also the misconfiguration alarm: with `PROXY_SECRET` unset it answers **503**
`{"status":"misconfigured",…}`, so an uptime ping catches the open-relay case
before a bill does.

---

## Option B — Cloudflare Worker (custom domain required)

Deployed: see «Production routing» above (`cloudflare/`). The older single-file
`worker.js` is NOT deployed and lacks the Telegram, Zernio, `/fetch`, `/webpush`
and realtime routes. On its own a Worker cannot reach OpenAI for an Iranian
caller, so it is useful only chained to a relay outside Cloudflare
(`OPENAI_UPSTREAM`).

---

## Option C — Netlify (last resort)

Reachability from Iran is unreliable, and free synchronous functions are capped
at ~10s. That is not enough for a synchronous blog draft, but the backend's
background create, poll and cancel calls each answer in well under the
function's 9s header timeout, so polling works here. Use it only to unblock
development, and prefer Deno Deploy for production.

1. `npx netlify-cli deploy --prod` from this folder, or connect the repo with
   base directory `openai-proxy`.
2. Site → Environment variables: `PROXY_SECRET` (+ the optional ones).
3. The function is routed at `/ai/*` (see its `config.path` and `netlify.toml`),
   so the base URL **includes `/ai`**:
   ```ini
   OPENAI_BASE_URL=https://<your-site>.netlify.app/ai/v1
   ```
4. Test:
   ```bash
   curl -sS https://<your-site>.netlify.app/ai/v1/models \
     -H "x-proxy-secret: $OPENAI_PROXY_SECRET" \
     -H "Authorization: Bearer $OPENAI_API_KEY"
   ```

---

## How the backend uses it

The API's `.env` (validated by `server/crates/bk-config`, schema `server/vocab/env-schema.json`):

```ini
OPENAI_BASE_URL=https://ai.bookora.net/v1     # this proxy, INCLUDING /v1
OPENAI_API_KEY=sk-proj-...                   # the real OpenAI key — only the VPS holds it
OPENAI_PROXY_SECRET=<same value as PROXY_SECRET on the proxy>
OPENAI_MODEL=gpt-6.1-sol                           # primary model for blog/SEO generation
OPENAI_FALLBACK_MODEL=gpt-4.1                # tried once on a model-level failure; empty disables
```

GPT-6.1 Sol is the shared writing model for blog posts, encyclopedia and landing
copy, quizzes and daily facts. Long articles retain `medium` reasoning; landing
copy, daily content and editing use `low`. A legacy `minimal` setting is sent as
`low` on GPT-6. Temperature is omitted for reasoning models. Primary cost rates
use $2 input / $0.10 cached input / $10 output per million tokens at the existing
1,100,000 rial/USD snapshot; maintain the exchange-rate snapshot for your own
deployment. Existing `.env` values override code defaults. Model capabilities
and prices: [official model documentation](https://developers.openai.com/api/docs/models/gpt-6.1-sol).

The server's OpenAI client (`server/crates/bk-openai`) appends `/responses` (and `/responses/{id}`,
`/responses/{id}/cancel`) to the base URL — which is why `OPENAI_BASE_URL` ends
with `/v1`, matching the shape of the real `https://api.openai.com/v1`. Every call
carries `Authorization: Bearer <key>` and `x-proxy-secret`.

Set `OPENAI_BASE_URL=https://api.openai.com/v1` and drop the secret header to run
against OpenAI directly from a machine that can reach it (e.g. a dev laptop) —
nothing else changes.

---

## Responses API + background polling

The backend calls OpenAI's Responses API in **background mode** and polls for
the result, instead of holding one request open for the whole generation.

**Why.** A gpt-5 article at `medium` reasoning effort can run for minutes, and a
synchronous request that long crosses two limits in the path:

- this relay's `UPSTREAM_TIMEOUT_MS`, which used to abort at 60s when OpenAI had
  not yet sent response headers (a non-streaming call sends none until it is done);
- Deno Deploy's own request cutoff — a sibling project measured a hard ~120s limit
  (503 `DEPLOYMENT_TIMED_OUT`) and saw gpt-5 at `medium` reach 95s, which is why it
  had to pin `low` effort.

Streaming would avoid the header timeout but still keeps one connection open for
minutes through a censored path. With polling, every exchange is a few seconds,
and a poll dropped in transit is simply retried on the next tick.

**Which paths.** All three go through the ordinary `/v1/*` forwarding:

| Call | Body | Allowlist |
|---|---|---|
| `POST /v1/responses` | JSON with `model`, `instructions`, `input`, `text`, `reasoning`, `max_output_tokens`, `background: true`, `store: true` → `{id, status: "queued"}` | `model` is checked |
| `GET /v1/responses/{id}` | none, every ~3s until `completed` / `failed` / `incomplete` / `cancelled` | no `model`, passes |
| `POST /v1/responses/{id}/cancel` | empty, best-effort on the backend's deadline | no `model`, passes |

The request body carries the alias (`gpt-6.1-sol`, `gpt-4.1`); OpenAI may echo a dated
snapshot name in the response, which the relay never inspects. Stored background
responses of the content pipelines hold platform marketing copy only; the photo
import's hold photographed patient records and are deleted straight after the
read (`DELETE /v1/responses/{id}`, retried by the backend's five-minute sweep until
it succeeds).

**No proxy change is required on the live Deno app beyond widening
`ALLOWED_MODELS`.** It already forwards any `/v1/*` path and method. The raised
120s header-timeout default in this repo is belt-and-braces for the backend's one
synchronous fallback (used if an account rejects `background`); the live app works
without redeploying it.

### Owner checklist

1. On Deno Deploy, set `ALLOWED_MODELS=gpt-6.1-sol,gpt-5*,gpt-4.1,gpt-image-1,text-embedding-3-small,gpt-transcribe*,gpt-4o-mini-tts` **first**. If the VPS
   switches to `gpt-6.1-sol` while the relay still allows only `gpt-4.1,gpt-4.1-mini`,
   every primary call gets 403 `model_not_allowed` and silently runs on the
   fallback.
   ```bash
   deno deploy env add ALLOWED_MODELS 'gpt-6.1-sol,gpt-5*,gpt-4.1,gpt-image-1,text-embedding-3-small,gpt-4o-transcribe,gpt-4o-mini-transcribe,gpt-transcribe*,gpt-4o-mini-tts' --org raegartargarian --app bookora-op
   ```
2. Confirm: a `POST /v1/responses` with `"model":"gpt-6.1-sol","background":true` returns
   an `id`, and `GET /v1/responses/<id>` returns its status.
3. Then switch `OPENAI_MODEL` (and the new `OPENAI_*` settings) on the VPS and
   redeploy the backend.
4. Publish this folder to the deploy repo once the changes are committed:
   ```bash
   git subtree push --prefix=openai-proxy proxy main
   ```

---

## What the relay does, precisely

| Concern | Behaviour |
|---|---|
| Path | Forwards from the first `/v1/` segment onward, verbatim, plus the query string. Works whether the host hands over `/v1/…`, `/ai/v1/…` or `/.netlify/functions/proxy/v1/…`. Anything else → 404. |
| Guard | `x-proxy-secret` compared in constant time against `PROXY_SECRET`. Mismatch → 403 before any upstream call. The header is stripped and never reaches OpenAI. **Fails closed**: an unset/blank `PROXY_SECRET` → 503 `proxy_not_configured` for every request, never a pass-through. |
| Key | `Authorization` is forwarded untouched. Missing → 401 `missing_authorization`. Nothing is stored. |
| Request headers | Allowlisted: `authorization`, `content-type`, `accept`, `openai-organization`, `openai-project`, `openai-beta`, `idempotency-key`, `user-agent`. `host`/`x-forwarded-*` never leak upstream. |
| Request body | Raw bytes (`arrayBuffer`, never `.text()`), so multipart/binary uploads survive. Capped at `MAX_BODY_BYTES` → 413. |
| Response | `ReadableStream` passed straight through — no buffering, no re-encoding. Upstream `content-type` is preserved (so `text/event-stream` stays SSE), plus `cache-control: no-cache, no-transform` and `x-accel-buffering: no` to stop any proxy in the path from buffering. Stale `content-encoding`/`content-length` are dropped, since the runtime already decoded the body. |
| Status & errors | Upstream status and OpenAI's error JSON are relayed verbatim, so the backend's existing 401/429/400 handling still works. |
| Model allowlist | `ALLOWED_MODELS` entries are exact ids or `prefix*`. Only a JSON body's `model` is checked; body-less polls and cancels pass. Refusal → 403 `model_not_allowed`, which the backend treats as a model-level failure and answers with its fallback model. |
| Timeouts | `UPSTREAM_TIMEOUT_MS` bounds the wait for response **headers** only (default 120s; 9s on Netlify); once they arrive the timer is cleared so long generations stream to completion. Timeout → 504 `upstream_timeout`; connection failure → 502 `upstream_unreachable`. |
| Proxy's own errors | Always OpenAI-shaped: `{"error":{"message":"…","type":"proxy_error","param":null,"code":"…"}}`. Codes: `proxy_not_configured`, `invalid_proxy_secret`, `unknown_path`, `missing_authorization`, `payload_too_large`, `model_not_allowed`, `upstream_timeout`, `upstream_unreachable`. |

---

## Tests

Path forwarding, the secret guard, key forwarding, the model allowlist (including
`prefix*` entries), the Responses background create/poll/cancel paths, the body
cap, SSE passthrough and the 502 path are all covered. No dependencies, no
network — `globalThis.fetch` is stubbed.

```bash
# Deno build
cd deno && deno test -A

# Cloudflare + Netlify builds
npm test          # node --test test/*.test.mjs
```

---

## Files

```
deno/main.ts                  Deno Deploy entrypoint (recommended target)
deno/main_test.ts             Deno tests
deno/deno.jsonc               tasks, fmt/lint config, deployctl hints
worker.js                     Cloudflare Worker, single file
netlify/functions/proxy.mjs   Netlify Functions v2 (Web Request/Response, streams)
netlify.toml                  publish dir + /ai/* routing
public/index.html             noindex placeholder page
test/worker.test.mjs          node:test suite for the Worker + Netlify builds
```

## Realtime route (phone assistant)

`GET /v1/realtime?model=<m>` with `Upgrade: websocket` is relayed to
`wss://api.openai.com/v1/realtime?model=<m>`, frames verbatim both ways, behind the same
`x-proxy-secret`. The key arrives in `Authorization` and goes upstream as OpenAI's
`openai-insecure-api-key.<key>` subprotocol — never stored. `ALLOWED_MODELS` is checked
against the `model` query parameter, so it must admit the assistant's model (`gpt-realtime*`).
`REALTIME_MAX_SECONDS` (default 1800) caps one session. Used by `server/crates/bk-voice/`
(`docs/VOICE.md`). Only `deno/main.ts` implements this route.

## Telegram route

`POST /telegram/bot<token>/<method>` forwards to `https://api.telegram.org/bot<token>/<method>`,
behind the same `x-proxy-secret` guard. Only `getMe`, `getChat`, `sendMessage`, `sendPhoto`,
`sendPoll` and `editMessageReplyMarkup` are forwarded; anything else is a 404. Uploads are capped by `TELEGRAM_MAX_BODY_BYTES`
(default 10 MiB). The bot token is sent by the backend and never stored here. Only
`deno/main.ts` implements this route — the Netlify and Worker variants do not.

## Zernio route (Instagram DMs and publishing)

`<METHOD> /zernio/api/v1/<path>` forwards to `https://zernio.com/api/v1/<path>` (Instagram DMs and publishing,
`server/crates/bk-zernio/`), behind the same `x-proxy-secret` guard. Only the
method + path pairs the backend calls are forwarded (`ZERNIO_PATHS` in `deno/main.ts`): profiles,
the Instagram connect URL, accounts (list, disconnect), inbox conversations and messages (list,
send), message attachments, the two comment replies, webhook settings and content retention, and
for publishing: create a post (`POST /posts`, publish now), find or read one (`GET /posts`,
`GET /posts/{id}`), `POST /media/presign`, the publishing limit and the analytics reads. The media
upload itself goes from the API straight to Zernio's storage host (the VPS reaches it), never
through this relay, so there is no media route here. Anything else — deleting or updating a post,
any other Zernio surface — is a 404: nothing is scheduled or deleted at the provider, and a leaked
secret cannot turn this into a general Zernio relay.

- Only `authorization`, `content-type` and `idempotency-key` go upstream. Bookora's Zernio key
  travels in `Authorization` from the backend on every call and is **never stored here**.
- The OpenAI `ALLOWED_MODELS` check does not apply.
- Redirects are passed back, never followed. Meta's CDN (attachments) is fetched by the backend
  through `/fetch`, so **if the deployed relay sets `FETCH_ALLOWED_HOSTS`, it must also list
  `*.cdninstagram.com,*.fbcdn.net,lookaside.fbsbx.com`**.
- `ZERNIO_MAX_BODY_BYTES` (optional, default `2097152`) caps a request body, checked on the
  declared length and on the bytes read (413 `payload_too_large`).
- Status, `content-type`, `retry-after`, `location` and the `x-ratelimit-*` headers come back;
  nothing else (no cookies).

Only `deno/main.ts` implements this route — the Netlify and Worker variants do not.

### Zernio release steps (the owner, at the batch release — never during development)

1. `git subtree push --prefix=openai-proxy proxy main`, then from `openai-proxy/deno`:
   `deno deploy --org raegartargarian --app bookora-op --prod --json --non-interactive`.
2. `deno deploy env list --org raegartargarian --app bookora-op`: if `FETCH_ALLOWED_HOSTS` is set,
   add `*.cdninstagram.com,*.fbcdn.net,lookaside.fbsbx.com` to it; `ALLOWED_MODELS` must admit the
   assistant's models (`INSTAGRAM_DM_MODEL`, `INSTAGRAM_DM_FALLBACK_MODEL`), the caption model
   (`INSTAGRAM_CAPTION_MODEL`; blank = the DM model) and `VOICE_COMMANDS_TRANSCRIBE_MODEL` (voice notes).
   Then redeploy (step 1's deploy). Publishing needs no relay variable of its own (no media route).
3. Verify: `curl -s -o /dev/null -w '%{http_code}' -H "x-proxy-secret: …" -H "authorization: Bearer x" https://bookora-op.raegartargarian.deno.net/zernio/api/v1/users`
   → `404`; `/zernio/api/v1/profiles` with the real Zernio key → `200`.
   `POST /zernio/api/v1/posts` with a bad key answers Zernio's 401 (not the relay's 404), and
   `DELETE /zernio/api/v1/posts/x` answers 404 `unknown_path`.
4. Console «اینستاگرام (Zernio)»: set the key, generate the webhook secret, «ثبت وب‌هوک», then
   «آزمایش اتصال» → ok.

## Web Push route (patient PWA notifications)

`POST /webpush?endpoint=<urlencoded subscription endpoint>` forwards one Web Push request to the
browser vendor's push service (`server/crates/bk-webpush/`, `PATIENT_PUSH_ROUTE=relay`, the
default), behind the same `x-proxy-secret` guard. The backend encrypts the payload (RFC 8291) and
signs the VAPID header on the VPS; the relay only carries the finished request, byte for byte.

- **POST only** (anything else 405), and the endpoint must be `https://` on exactly one of
  `WEBPUSH_HOSTS` in `deno/main.ts` — `fcm.googleapis.com`, `web.push.apple.com`,
  `updates.push.services.mozilla.com` — with no port (not even `:443`) and no user-info; anything
  else is 400 `invalid_endpoint` and never reaches upstream. The backend refuses any other host at
  subscribe time with the same list (`PUSH_SERVICE_HOSTS` in `@bookora/shared`,
  mirrored by `PUSH_HOSTS` in `server/crates/bk-webpush/src/hosts.rs`); no test reads this file
  since the Node parity spec retired, so change all of them together.
- Only `authorization`, `content-encoding`, `content-type`, `crypto-key`, `encryption`, `ttl`,
  `urgency` and `topic` go upstream (no cookie, no forwarded-for, not the proxy secret).
- `WEBPUSH_MAX_BODY_BYTES` (optional, default `8192`) caps the body, checked on the declared length
  and on the bytes read (413 `payload_too_large`).
- Redirects are never followed. The push service's status comes back with `retry-after` (and
  `content-type`) and at most 1 KiB of its body; a network failure is 502 `upstream_unreachable`
  (504 `upstream_timeout` after `UPSTREAM_TIMEOUT_MS`). The endpoint is a credential of the
  subscription: the relay never logs it and no error message names it.
- Every answer passed through from the push service carries `x-webpush-upstream: 1`; the relay's
  own answers (400, 403, 413, 502, 504, an unknown path) never do. The backend drops or counts a
  subscription only on a marked answer, so a relay without this route cannot delete them.
- The OpenAI `ALLOWED_MODELS` check does not apply.

Only `deno/main.ts` implements this route — Deno Deploy is the production host; `worker.js` and
`netlify/` are untouched and do not carry it.

### Web Push release steps (the owner, at the batch release — never during development)

1. `git subtree push --prefix=openai-proxy proxy main`, then from `openai-proxy/deno`:
   `deno deploy --org raegartargarian --app bookora-op --prod --json --non-interactive`.
   No relay variable is needed (`WEBPUSH_MAX_BODY_BYTES` only to change the 8 KiB cap).
2. Verify: `curl -s -o /dev/null -w '%{http_code}' -X POST -H "x-proxy-secret: …" 'https://bookora-op.raegartargarian.deno.net/webpush?endpoint=https%3A%2F%2Fexample.com%2Fx'`
   → `400`; the same with `-X GET` → `405`; with `endpoint=https%3A%2F%2Ffcm.googleapis.com%2Ffcm%2Fsend%2Fx`
   and an empty body → FCM's own 4xx (not the relay's 400).
3. From the VPS, check whether the three push hosts answer directly
   (`curl -sI https://fcm.googleapis.com https://web.push.apple.com https://updates.push.services.mozilla.com`);
   if they all do, `PATIENT_PUSH_ROUTE=direct` in the remote `.env` skips the relay.

## FCM route

Both apps' push notifications (`net.bookora.patient`, `net.bookora.clinic`) go out through Firebase
Cloud Messaging, one project (`bookora-fb8f0`), every app push category.
Two method + path pairs only (`FCM_PATHS` in `deno/main.ts`), behind the same `x-proxy-secret`:

- `POST /fcm/token` → `https://oauth2.googleapis.com/token`: the backend's signed service-account
  assertion swapped for an access token. The body must be form-encoded with exactly `grant_type`
  (`urn:ietf:params:oauth:grant-type:jwt-bearer`) and `assertion` (three base64url segments); only
  `content-type` goes upstream.
- `POST /fcm/v1/projects/<FCM_PROJECT_ID>/messages:send` → the same path on `fcm.googleapis.com`,
  for ONE pinned project. Needs `Authorization` (401 `missing_authorization`); only `authorization`
  and `content-type` go upstream. The body must be the closed message shape, checked by
  `isFcmMessageBody`: `{ message }` with `token`, `notification` (`title` up to `FCM_TITLE_MAX`,
  `body` up to `FCM_BODY_MAX`), `android` (`collapse_key` from `FCM_COLLAPSE_KEYS`, `notification`
  exactly `{ channel_id }` from `FCM_CHANNELS`) and `data` of exactly `k` and `i`. All of
  `notification`, `android` and `data` are required; every leaf a string. `k` is a code from
  `FCM_APP_PUSH_CODES` (the exact list, not a pattern) and must sit on its own category's channel
  and collapse key; `i` is an opaque id of `FCM_OPAQUE_ID_LENGTH` characters. Banned words
  (`FCM_BANNED_WORDS`) refuse the body of a cycle push only (a code whose category is `cycle`). No topic, condition, `validate_only`, apns or webpush
  block. `packages/shared/test/app-push-relay-parity.spec.ts` holds the relay's lists equal to
  `@bookora/shared/app-push` — change both together.
- Any other method, path, project, a query string, a dot segment or an encoded slash is 404
  `unknown_path`; a refused body is 400 `fcm_body_refused`; an unset `FCM_PROJECT_ID` is 503
  `fcm_not_configured`; over 4 KiB (declared or read) is 413. All of these are refused before any
  upstream call.
- Redirects are never followed. Google's status comes back with `content-type`, `retry-after`
  and `x-fcm-upstream: 1`; the relay's own answers never carry the marker, so the backend never
  drops a device on the relay's word. No key is stored here and nothing is logged.
- `FCM_PROJECT_ID` is set on BOTH hosts (Deno Deploy and the Worker's `[vars]`). The OpenAI
  `ALLOWED_MODELS` check does not apply.

The Worker serves `/fcm/*` itself (it is not chained to the Deno relay). If Google ever refuses the
Worker's egress, the answer is a second Worker var, not a change to the backend.

### FCM release steps (the owner, at the batch release — never during development)

A redeploy of both hosts (Deno Deploy and the Cloudflare Worker) is needed for this change, because the body check moved; no new env on the relay.

1. `git subtree push --prefix=openai-proxy proxy main`.
2. From `openai-proxy/deno`: `deno deploy --org raegartargarian --app bookora-op --prod --json --non-interactive`
   (`FCM_PROJECT_ID=bookora-fb8f0` is already set on the app, 2026-12-11; an env change only
   takes effect with this redeploy).
3. From `openai-proxy/cloudflare`: `npx wrangler deploy` (`FCM_PROJECT_ID = "bookora-fb8f0"` is
   already under `[vars]` in `wrangler.toml`).
4. Verify: `curl -s -X POST -H "x-proxy-secret: …" https://ai.bookoracloud.ir/fcm/v1/projects/<id>/messages:send`
   → 401 `missing_authorization` (the route is live, nothing was sent).

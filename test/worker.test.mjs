/**
 * Node test for the Cloudflare/Netlify builds of the relay: path forwarding and
 * the secret guard. Run with `npm test` (node --test, no dependencies).
 *
 * `globalThis.fetch` is stubbed so nothing leaves the machine; the stub records
 * what the proxy would have sent upstream.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import worker, {
  DEFAULT_TIMEOUT_MS,
  extractModel,
  handleRequest,
  isModelAllowed,
  parseAllowedModels,
  resolveUpstreamPath,
  safeEqual,
} from '../worker.js';
import {
  DEFAULT_TIMEOUT_MS as NETLIFY_DEFAULT_TIMEOUT_MS,
  handleRequest as netlifyHandleRequest,
  isModelAllowed as netlifyIsModelAllowed,
} from '../netlify/functions/proxy.mjs';

const SECRET = 's3cret-value';
const KEY = 'Bearer sk-test-key';

function stubFetch(response) {
  const captured = [];
  const original = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => {
    captured.push({ url: String(url), init });
    return Promise.resolve(response());
  };
  return {
    captured,
    restore() {
      globalThis.fetch = original;
    },
  };
}

const okJson = () =>
  new Response(JSON.stringify({ id: 'chatcmpl-1' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

function post(path, body, headers = {}) {
  return new Request(`https://ai.bookora.net${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: KEY, ...headers },
    body: JSON.stringify(body),
  });
}

test('resolveUpstreamPath forwards the whole /v1 path from any host shape', () => {
  assert.equal(resolveUpstreamPath('/v1/chat/completions'), '/v1/chat/completions');
  assert.equal(resolveUpstreamPath('/v1/responses'), '/v1/responses');
  assert.equal(resolveUpstreamPath('/v1/embeddings'), '/v1/embeddings');
  assert.equal(resolveUpstreamPath('/v1/models/gpt-4.1'), '/v1/models/gpt-4.1');
  assert.equal(resolveUpstreamPath('/ai/v1/chat/completions'), '/v1/chat/completions');
  assert.equal(
    resolveUpstreamPath('/.netlify/functions/proxy/v1/chat/completions'),
    '/v1/chat/completions',
  );
  assert.equal(resolveUpstreamPath('/'), null);
  assert.equal(resolveUpstreamPath('/wp-login.php'), null);
});

test('safeEqual compares exactly and tolerates non-strings', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual(null, 'abc'), false);
});

test('parseAllowedModels trims and drops empties', () => {
  assert.deepEqual([...parseAllowedModels(' gpt-4.1-mini , gpt-4.1 ,')], [
    'gpt-4.1-mini',
    'gpt-4.1',
  ]);
  assert.equal(parseAllowedModels(undefined).size, 0);
});

test('extractModel only reads JSON bodies', () => {
  const bytes = new TextEncoder().encode('{"model":"gpt-4.1-mini"}');
  assert.equal(extractModel(bytes, 'application/json'), 'gpt-4.1-mini');
  assert.equal(extractModel(bytes, 'multipart/form-data; boundary=x'), null);
  assert.equal(extractModel(null, 'application/json'), null);
});

test('secret guard blocks missing and wrong secrets before any upstream call', async () => {
  const stub = stubFetch(okJson);
  try {
    const missing = await handleRequest(post('/v1/chat/completions', {}), {
      PROXY_SECRET: SECRET,
    });
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).error.code, 'invalid_proxy_secret');

    const wrong = await handleRequest(
      post('/v1/chat/completions', {}, { 'x-proxy-secret': 'nope' }),
      { PROXY_SECRET: SECRET },
    );
    assert.equal(wrong.status, 403);
    assert.equal(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

test('the default export forwards a guarded request to api.openai.com', async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await worker.fetch(
      post('/v1/chat/completions', { model: 'gpt-4.1-mini' }, { 'x-proxy-secret': SECRET }),
      { PROXY_SECRET: SECRET },
    );
    assert.equal(res.status, 200);
    assert.equal(stub.captured.length, 1);
    assert.equal(stub.captured[0].url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(stub.captured[0].init.headers.get('authorization'), KEY);
    assert.equal(stub.captured[0].init.headers.get('x-proxy-secret'), null);
  } finally {
    stub.restore();
  }
});

test('query strings survive and non-/v1 paths 404', async () => {
  const stub = stubFetch(okJson);
  try {
    const ok = await handleRequest(
      new Request('https://ai.bookora.net/v1/models?limit=5', {
        headers: { authorization: KEY, 'x-proxy-secret': SECRET },
      }),
      { PROXY_SECRET: SECRET },
    );
    assert.equal(ok.status, 200);
    assert.equal(stub.captured[0].url, 'https://api.openai.com/v1/models?limit=5');

    const missed = await handleRequest(
      new Request('https://ai.bookora.net/admin', {
        headers: { authorization: KEY, 'x-proxy-secret': SECRET },
      }),
      { PROXY_SECRET: SECRET },
    );
    assert.equal(missed.status, 404);
    assert.equal(stub.captured.length, 1);
  } finally {
    stub.restore();
  }
});

test('a request without Authorization is rejected with 401', async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      new Request('https://ai.bookora.net/v1/models', { headers: { 'x-proxy-secret': SECRET } }),
      { PROXY_SECRET: SECRET },
    );
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'missing_authorization');
    assert.equal(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

test('the model allowlist blocks unlisted models', async () => {
  const stub = stubFetch(okJson);
  const env = { PROXY_SECRET: SECRET, ALLOWED_MODELS: 'gpt-4.1-mini,gpt-4.1' };
  try {
    const blocked = await handleRequest(
      post('/v1/chat/completions', { model: 'o3-pro' }, { 'x-proxy-secret': SECRET }),
      env,
    );
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).error.code, 'model_not_allowed');

    const allowed = await handleRequest(
      post('/v1/chat/completions', { model: 'gpt-4.1' }, { 'x-proxy-secret': SECRET }),
      env,
    );
    assert.equal(allowed.status, 200);
    assert.equal(stub.captured.length, 1);
  } finally {
    stub.restore();
  }
});

test('oversized bodies are rejected with 413', async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await handleRequest(
      post(
        '/v1/chat/completions',
        { model: 'gpt-4.1-mini', input: 'x'.repeat(500) },
        { 'x-proxy-secret': SECRET },
      ),
      { PROXY_SECRET: SECRET, MAX_BODY_BYTES: '100' },
    );
    assert.equal(res.status, 413);
    assert.equal(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

test('SSE responses stream through untouched', async () => {
  const chunks = ['data: {"choices":[{"delta":{"content":"سلام"}}]}\n\n', 'data: [DONE]\n\n'];
  const stub = stubFetch(() => {
    const enc = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' },
    });
  });
  try {
    const res = await handleRequest(
      post(
        '/v1/chat/completions',
        { model: 'gpt-4.1-mini', stream: true },
        { 'x-proxy-secret': SECRET },
      ),
      { PROXY_SECRET: SECRET },
    );
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.equal(res.headers.get('content-encoding'), null);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    assert.equal(await res.text(), chunks.join(''));
  } finally {
    stub.restore();
  }
});

test('upstream failure becomes a 502 with an OpenAI-shaped body', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error('dns failure'));
  try {
    const res = await handleRequest(
      post('/v1/chat/completions', { model: 'gpt-4.1-mini' }, { 'x-proxy-secret': SECRET }),
      { PROXY_SECRET: SECRET },
    );
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, 'upstream_unreachable');
    assert.match(body.error.message, /dns failure/);
  } finally {
    globalThis.fetch = original;
  }
});

test('the Netlify build behaves identically behind its /ai prefix', async () => {
  const stub = stubFetch(okJson);
  try {
    const blocked = await netlifyHandleRequest(post('/ai/v1/chat/completions', {}), {
      PROXY_SECRET: SECRET,
    });
    assert.equal(blocked.status, 403);

    const ok = await netlifyHandleRequest(
      post('/ai/v1/chat/completions', { model: 'gpt-4.1-mini' }, { 'x-proxy-secret': SECRET }),
      { PROXY_SECRET: SECRET },
    );
    assert.equal(ok.status, 200);
    assert.equal(stub.captured[0].url, 'https://api.openai.com/v1/chat/completions');

    const health = await netlifyHandleRequest(new Request('https://x.netlify.app/ai/healthz'), {
      PROXY_SECRET: SECRET,
    });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
  } finally {
    stub.restore();
  }
});

// --- fail closed on a missing PROXY_SECRET ---------------------------------
//
// The guard used to be `if (env.PROXY_SECRET && !safeEqual(...))`, so a deploy
// that forgot the variable served EVERY caller: an open, anonymising relay to
// api.openai.com on our hostname, at a public Deno Deploy URL. The relay now
// refuses to serve at all rather than serve unauthenticated.

test('an unset PROXY_SECRET refuses to serve instead of relaying (worker)', async () => {
  const stub = stubFetch(okJson);
  try {
    for (const env of [{}, { PROXY_SECRET: '' }, { PROXY_SECRET: '   ' }]) {
      const res = await handleRequest(
        post('/v1/chat/completions', { model: 'gpt-4.1-mini' }, { 'x-proxy-secret': SECRET }),
        env,
      );
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error.code, 'proxy_not_configured');
    }
    assert.equal(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

test('an unset PROXY_SECRET refuses to serve instead of relaying (netlify)', async () => {
  const stub = stubFetch(okJson);
  try {
    const res = await netlifyHandleRequest(
      post('/ai/v1/chat/completions', { model: 'gpt-4.1-mini' }, { 'x-proxy-secret': SECRET }),
      {},
    );
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'proxy_not_configured');
    assert.equal(stub.captured.length, 0);
  } finally {
    stub.restore();
  }
});

test('/healthz reports the misconfiguration loudly instead of answering ok', async () => {
  const healthy = await handleRequest(new Request('https://ai.bookora.net/healthz'), {
    PROXY_SECRET: SECRET,
  });
  assert.equal(healthy.status, 200);
  assert.equal((await healthy.json()).status, 'ok');

  const broken = await handleRequest(new Request('https://ai.bookora.net/healthz'), {});
  assert.equal(broken.status, 503);
  const body = await broken.json();
  assert.equal(body.status, 'misconfigured');
  assert.match(body.error, /PROXY_SECRET/);

  const brokenNetlify = await netlifyHandleRequest(
    new Request('https://site.netlify.app/ai/healthz'),
    {},
  );
  assert.equal(brokenNetlify.status, 503);
  assert.equal((await brokenNetlify.json()).status, 'misconfigured');
});

// --- Responses API, background polling -------------------------------------
//
// The backend creates a background response, polls it by id and may cancel it.
// The poll and the cancel carry no model, so the allowlist must let them through;
// the create carries the alias, which a `prefix*` entry has to admit.

const RESPONSES_ALLOWLIST = 'gpt-6.1-sol,gpt-5*,gpt-4.1';

test('isModelAllowed matches exact entries and trailing-* prefixes only', () => {
  for (const check of [isModelAllowed, netlifyIsModelAllowed]) {
    const allowed = parseAllowedModels(RESPONSES_ALLOWLIST);
    assert.equal(check('gpt-5', allowed), true);
    assert.equal(check('gpt-5-mini', allowed), true);
    assert.equal(check('gpt-5-2025-08-07', allowed), true);
    assert.equal(check('gpt-4.1', allowed), true);
    assert.equal(check('gpt-6.1-sol', allowed), true);
    assert.equal(check('gpt-6-astra', allowed), false);
    // An exact entry is not a prefix, and a wildcard never leaks to another family.
    assert.equal(check('gpt-4.1-mini', allowed), false);
    assert.equal(check('gpt-4.1-2025-04-14', allowed), false);
    assert.equal(check('o3-pro', allowed), false);
    assert.equal(check('gpt-4o', allowed), false);
    // No allowlist configured: everything passes.
    assert.equal(check('anything', parseAllowedModels(undefined)), true);
  }
});

for (const [name, handler] of [['worker', handleRequest], ['netlify', netlifyHandleRequest]]) {
  for (const path of ['/v1/responses', '/v1/chat/completions']) {
    test(`gpt-6.1-sol passes the content-model allowlist at ${path} (${name})`, async () => {
      const stub = stubFetch(okJson);
      try {
        const body = { model: 'gpt-6.1-sol', input: 'سلام', reasoning: { effort: 'low' } };
        const res = await handler(
          post(path, body, { 'x-proxy-secret': SECRET }),
          { PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST },
        );
        assert.equal(res.status, 200);
        assert.equal(stub.captured[0].url, `https://api.openai.com${path}`);
        assert.deepEqual(await new Response(stub.captured[0].init.body).json(), body);
      } finally {
        stub.restore();
      }
    });
  }
}

test('the default header timeout is 120s (worker) and stays 9s (netlify)', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 120000);
  assert.equal(NETLIFY_DEFAULT_TIMEOUT_MS, 9000);
});

test('a background create on gpt-5 passes a gpt-5* allowlist', async () => {
  const stub = stubFetch(() => Response.json({ id: 'resp_abc', status: 'queued' }));
  try {
    const res = await handleRequest(
      post(
        '/v1/responses',
        { model: 'gpt-5', background: true, store: true },
        { 'x-proxy-secret': SECRET },
      ),
      { PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST },
    );
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'queued');
    assert.equal(stub.captured.length, 1);
    assert.equal(stub.captured[0].url, 'https://api.openai.com/v1/responses');
    assert.equal(stub.captured[0].init.method, 'POST');
  } finally {
    stub.restore();
  }
});

test('a body-less poll GET /v1/responses/{id} is forwarded under an allowlist', async () => {
  const stub = stubFetch(() => Response.json({ id: 'resp_abc', status: 'in_progress' }));
  try {
    const res = await handleRequest(
      new Request('https://ai.bookora.net/v1/responses/resp_abc', {
        headers: { authorization: KEY, 'x-proxy-secret': SECRET, accept: 'application/json' },
      }),
      { PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST },
    );
    assert.equal(res.status, 200);
    assert.equal(stub.captured.length, 1);
    assert.equal(stub.captured[0].url, 'https://api.openai.com/v1/responses/resp_abc');
    assert.equal(stub.captured[0].init.method, 'GET');
    assert.equal(stub.captured[0].init.body, undefined);
    assert.equal(stub.captured[0].init.headers.get('authorization'), KEY);
    assert.equal(stub.captured[0].init.headers.get('x-proxy-secret'), null);
  } finally {
    stub.restore();
  }
});

test('an empty-body cancel POST is forwarded under an allowlist', async () => {
  const stub = stubFetch(() => Response.json({ id: 'resp_abc', status: 'cancelled' }));
  try {
    const res = await handleRequest(
      new Request('https://ai.bookora.net/v1/responses/resp_abc/cancel', {
        method: 'POST',
        headers: { authorization: KEY, 'x-proxy-secret': SECRET, accept: 'application/json' },
      }),
      { PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST },
    );
    assert.equal(res.status, 200);
    assert.equal(stub.captured.length, 1);
    assert.equal(stub.captured[0].url, 'https://api.openai.com/v1/responses/resp_abc/cancel');
    assert.equal(stub.captured[0].init.method, 'POST');
  } finally {
    stub.restore();
  }
});

test('gpt-4.1-mini is refused by a gpt-5*,gpt-4.1 allowlist (worker and netlify)', async () => {
  const stub = stubFetch(okJson);
  const env = { PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST };
  try {
    const body = { model: 'gpt-4.1-mini', background: true };
    const res = await handleRequest(
      post('/v1/responses', body, { 'x-proxy-secret': SECRET }),
      env,
    );
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'model_not_allowed');

    const viaNetlify = await netlifyHandleRequest(
      post('/ai/v1/responses', body, { 'x-proxy-secret': SECRET }),
      env,
    );
    assert.equal(viaNetlify.status, 403);
    assert.equal((await viaNetlify.json()).error.code, 'model_not_allowed');
    assert.equal(stub.captured.length, 0);

    const poll = await netlifyHandleRequest(
      new Request('https://x.netlify.app/ai/v1/responses/resp_abc', {
        headers: { authorization: KEY, 'x-proxy-secret': SECRET },
      }),
      env,
    );
    assert.equal(poll.status, 200);
    assert.equal(stub.captured[0].url, 'https://api.openai.com/v1/responses/resp_abc');
  } finally {
    stub.restore();
  }
});

// --- «ثبت اطلاعات از روی عکس»: vision reads with delete-after-read ------------
//
// The photo import sends a photographed page as `input_image` data URLs in a
// background Responses call on `gpt-5-mini`, keeps the body under 1.9 MB (the
// relay's default cap is 2 MiB), and deletes the stored response after reading
// it. None of that needs a relay change; these pin that it does not.

/** A Responses body carrying data-URL images, padded to exactly `bytes`. */
function visionBody(bytes) {
  const shell = {
    model: 'gpt-5-mini',
    instructions: 'transcribe',
    background: true,
    store: true,
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'A clinic patient list.' },
          { type: 'input_image', image_url: 'data:image/jpeg;base64,', detail: 'low' },
          { type: 'input_image', image_url: 'data:image/jpeg;base64,', detail: 'high' },
        ],
      },
    ],
  };
  const empty = JSON.stringify(shell).length;
  const pad = Math.max(0, bytes - empty);
  shell.input[0].content[1].image_url += 'A'.repeat(Math.floor(pad / 2));
  shell.input[0].content[2].image_url += 'A'.repeat(pad - Math.floor(pad / 2));
  const text = JSON.stringify(shell);
  assert.equal(text.length, bytes);
  return text;
}

function rawPost(path, text) {
  return new Request(`https://ai.bookora.net${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: KEY,
      'x-proxy-secret': SECRET,
      'content-length': String(text.length),
    },
    body: text,
  });
}

for (const [name, handle, prefix] of [
  ['worker', handleRequest, ''],
  ['netlify', netlifyHandleRequest, '/ai'],
]) {
  test(`DELETE /v1/responses/{id} is forwarded under a gpt-5*,gpt-4.1 allowlist with no body (${name})`, async () => {
    const stub = stubFetch(() => Response.json({ id: 'resp_abc', object: 'response', deleted: true }));
    try {
      const res = await handle(
        new Request(`https://ai.bookora.net${prefix}/v1/responses/resp_abc`, {
          method: 'DELETE',
          headers: { authorization: KEY, 'x-proxy-secret': SECRET, accept: 'application/json' },
        }),
        { PROXY_SECRET: SECRET, ALLOWED_MODELS: RESPONSES_ALLOWLIST },
      );
      assert.equal(res.status, 200);
      assert.equal((await res.json()).deleted, true);
      assert.equal(stub.captured.length, 1);
      assert.equal(stub.captured[0].url, 'https://api.openai.com/v1/responses/resp_abc');
      assert.equal(stub.captured[0].init.method, 'DELETE');
      assert.equal(stub.captured[0].init.body, undefined);
      assert.equal(stub.captured[0].init.headers.get('authorization'), KEY);
      assert.equal(stub.captured[0].init.headers.get('x-proxy-secret'), null);
    } finally {
      stub.restore();
    }
  });

  test(`a ~1.9 MB gpt-5-mini body with input_image data URLs passes the default cap (${name})`, async () => {
    const stub = stubFetch(() => Response.json({ id: 'resp_img', status: 'queued' }));
    try {
      const text = visionBody(1_900_000);
      const res = await handle(rawPost(`${prefix}/v1/responses`, text), {
        PROXY_SECRET: SECRET,
        ALLOWED_MODELS: RESPONSES_ALLOWLIST,
      });
      assert.equal(res.status, 200);
      assert.equal(stub.captured.length, 1);
      const forwarded = stub.captured[0].init.body;
      const size =
        typeof forwarded === 'string' ? forwarded.length : new Uint8Array(forwarded).byteLength;
      assert.equal(size, 1_900_000);
    } finally {
      stub.restore();
    }
  });

  test(`the same body past 2 097 152 bytes is 413 payload_too_large, never sent upstream (${name})`, async () => {
    const stub = stubFetch(okJson);
    try {
      const res = await handle(rawPost(`${prefix}/v1/responses`, visionBody(2_097_153)), {
        PROXY_SECRET: SECRET,
        ALLOWED_MODELS: RESPONSES_ALLOWLIST,
      });
      assert.equal(res.status, 413);
      assert.equal((await res.json()).error.code, 'payload_too_large');
      assert.equal(stub.captured.length, 0);
    } finally {
      stub.restore();
    }
  });
}

const multipart = (fields, boundary = 'xBOUNDARYx', quoted = false) => {
  const body = fields
    .map(([name, value, file]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${file ? '; filename="a.webm"' : ''}\r\n\r\n${value}\r\n`)
    .join('') + `--${boundary}--\r\n`;
  return {
    body,
    type: `multipart/form-data; boundary=${quoted ? `"${boundary}"` : boundary}`,
  };
};

test('extractModel reads the model part of a multipart body', () => {
  for (const quoted of [false, true]) {
    const { body, type } = multipart([['file', 'AUDIO', true], ['model', 'gpt-4o-transcribe']], 'b-1', quoted);
    assert.equal(extractModel(new TextEncoder().encode(body), type), 'gpt-4o-transcribe');
  }
  const none = multipart([['file', 'AUDIO', true], ['language', 'fa']]);
  assert.equal(extractModel(new TextEncoder().encode(none.body), none.type), null);
  const twice = multipart([['model', 'gpt-4o-transcribe'], ['model', 'gpt-9-secret']]);
  assert.equal(extractModel(new TextEncoder().encode(twice.body), twice.type), null);
});

test('the model allowlist applies to multipart bodies and forwards them untouched', async () => {
  const env = { PROXY_SECRET: SECRET, ALLOWED_MODELS: 'gpt-4o-transcribe' };
  const send = (fields) => {
    const { body, type } = multipart(fields);
    return new Request('https://ai.bookora.net/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'content-type': type, authorization: KEY, 'x-proxy-secret': SECRET },
      body,
    });
  };
  const stub = stubFetch(okJson);
  try {
    const ok = await handleRequest(send([['file', 'AUDIO', true], ['model', 'gpt-4o-transcribe']]), env);
    assert.equal(ok.status, 200);
    assert.equal(stub.captured.length, 1);
    assert.equal(
      new TextDecoder().decode(stub.captured[0].init.body),
      multipart([['file', 'AUDIO', true], ['model', 'gpt-4o-transcribe']]).body,
    );
    const bad = await handleRequest(send([['file', 'AUDIO', true], ['model', 'gpt-9-secret']]), env);
    assert.equal(bad.status, 403);
    const missing = await handleRequest(send([['file', 'AUDIO', true]]), env);
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).error.code, 'model_not_allowed');
    assert.equal(stub.captured.length, 1);
  } finally {
    stub.restore();
  }
});

test('extractModel resists multipart parsing tricks (fail closed on ambiguity)', () => {
  const T = 'multipart/form-data; boundary=B';
  const x = (s) => extractModel(new TextEncoder().encode(s), T);
  const part = (hdr, val) => `--B\r\n${hdr}\r\n\r\n${val}\r\n`;
  const end = '--B--\r\n';
  const cd = (n) => `Content-Disposition: form-data; ${n}`;
  // name forms
  for (const n of ['name="model"', 'name=model', 'name = "model"', 'NAME=model', "name*=utf-8''model", 'name="MODEL"']) {
    assert.equal(x(part(cd(n), 'gpt-4o-transcribe') + end)?.toLowerCase(), 'gpt-4o-transcribe', n);
  }
  // fake part planted mid-line inside file bytes is not a part
  const fake = '\r\nxx--B\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt-4o-transcribe';
  assert.equal(x(part(cd('name="file"; filename="a"'), 'AUDIO' + fake) + part(cd('name=model'), 'gpt-9-secret') + end), 'gpt-9-secret');
  // fake part in the epilogue is ignored
  assert.equal(
    x(part(cd('name=model'), 'gpt-9-secret') + end + part(cd('name="model"'), 'gpt-4o-transcribe')),
    'gpt-9-secret',
  );
  // two real model parts, in any spelling, refuse
  assert.equal(x(part(cd('name="model"'), 'gpt-4o-transcribe') + part(cd('name=model'), 'gpt-9-secret') + end), null);
  // two name params in one header refuse
  assert.equal(x(part(cd('name="model"; name="file"'), 'gpt-4o-transcribe') + end), null);
  // folded header, missing closing delimiter, LF-only bodies refuse
  assert.equal(x(part(cd('name="model"') + '\r\n ;x=1', 'gpt-4o-transcribe') + end), null);
  assert.equal(x(part(cd('name="model"'), 'gpt-4o-transcribe')), null);
  assert.equal(x('--B\nContent-Disposition: form-data; name="model"\n\ngpt-4o-transcribe\n--B--\n'), null);
});

test('multipart header scanning is linear on a pathological header line', async () => {
  const T = 'multipart/form-data; boundary=B';
  const evil = 'content-disposition:;'.repeat(50_000); // ~1 MiB
  const t0 = performance.now();
  const r = extractModel(new TextEncoder().encode(`--B\r\n${evil}\r\n\r\nx\r\n--B--\r\n`), T);
  assert.equal(r, null);
  assert.ok(performance.now() - t0 < 200, `took ${performance.now() - t0} ms`);
  const t1 = performance.now();
  const small = 'Content-Disposition: ;'.repeat(300); // under the cap, many params
  extractModel(new TextEncoder().encode(`--B\r\n${small}\r\n\r\nx\r\n--B--\r\n`), T);
  assert.ok(performance.now() - t1 < 200);
});

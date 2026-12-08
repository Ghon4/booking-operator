import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/src/index.js';

const VERIFY_TOKEN = 'verify-me';
const APP_SECRET = 'app-secret';

function makeEnv(store) {
  return {
    VERIFY_TOKEN,
    APP_SECRET,
    PHONE_NUMBER_ID: '1234',
    ACCESS_TOKEN: 'token',
    MESSAGES: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async run() {
                if (sql.startsWith('INSERT')) {
                  const [id] = args;
                  if (store.has(id)) return { meta: { changes: 0 } };
                  store.set(id, args);
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 1 } };
              },
            };
          },
        };
      },
    },
  };
}

async function sign(body, secret) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return 'sha256=' + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function payload(id, text = 'السلام عليكم') {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          contacts: [{ profile: { name: 'Mohamed' }, wa_id: '201159480900' }],
          messages: [{ id, from: '201159480900', timestamp: '1765000000', type: 'text', text: { body: text } }],
        },
      }],
    }],
  });
}

// No outbound call in tests: the Graph API is not reachable from here.
globalThis.fetch = async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.reply' }] }), { status: 200 });

test('verification handshake echoes the challenge', async () => {
  const env = makeEnv(new Map());
  const response = await worker.fetch(
    new Request(`https://w.example/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=42`),
    env,
    { waitUntil() {} }
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '42');
});

test('a wrong verify token is refused', async () => {
  const env = makeEnv(new Map());
  const response = await worker.fetch(
    new Request('https://w.example/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42'),
    env,
    { waitUntil() {} }
  );
  assert.equal(response.status, 403);
});

test('a bad signature is refused', async () => {
  const env = makeEnv(new Map());
  const body = payload('wamid.1');
  const response = await worker.fetch(
    new Request('https://w.example/webhook', {
      method: 'POST',
      body,
      headers: { 'x-hub-signature-256': 'sha256=deadbeef' },
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(response.status, 401);
});

test('a signed message is accepted and stored once', async () => {
  const store = new Map();
  const env = makeEnv(store);
  const body = payload('wamid.2');
  const headers = { 'x-hub-signature-256': await sign(body, APP_SECRET) };
  let work;
  const response = await worker.fetch(
    new Request('https://w.example/webhook', { method: 'POST', body, headers }),
    env,
    { waitUntil(promise) { work = promise; } }
  );
  assert.equal(response.status, 200);
  await work;
  assert.equal(store.size, 1);
  assert.equal(store.get('wamid.2')[1], '201159480900');
});

test('a repeated message does not store or reply twice', async () => {
  const store = new Map();
  const env = makeEnv(store);
  const body = payload('wamid.3');
  const headers = { 'x-hub-signature-256': await sign(body, APP_SECRET) };
  let replies = 0;
  globalThis.fetch = async () => {
    replies += 1;
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.reply' }] }), { status: 200 });
  };
  for (let i = 0; i < 2; i += 1) {
    let work;
    await worker.fetch(new Request('https://w.example/webhook', { method: 'POST', body, headers }), env, { waitUntil(p) { work = p; } });
    await work;
  }
  assert.equal(store.size, 1);
  assert.equal(replies, 1);
});

test('a signed message is accepted on a deploy with no D1 binding', async () => {
  const env = { VERIFY_TOKEN, APP_SECRET };
  const body = payload('wamid.9');
  const headers = { 'x-hub-signature-256': await sign(body, APP_SECRET) };
  let work;
  const response = await worker.fetch(
    new Request('https://w.example/webhook', { method: 'POST', body, headers }),
    env,
    { waitUntil(promise) { work = promise; } }
  );
  assert.equal(response.status, 200);
  await work;
});

test('unsigned traffic is refused when no app secret is configured', async () => {
  const env = { VERIFY_TOKEN };
  const body = payload('wamid.nosecret');
  const response = await worker.fetch(
    new Request('https://w.example/webhook', { method: 'POST', body }),
    env,
    { waitUntil() {} }
  );
  assert.equal(response.status, 503);
});

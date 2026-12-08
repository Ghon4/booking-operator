// WhatsApp Cloud API webhook for the booking operator.
// Night 1 scope: prove the verification handshake, store each inbound message
// exactly once, and send one reply through the Graph API so the round trip is real.

const GRAPH = 'https://graph.facebook.com/v21.0';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return json({ ok: true, service: 'booking-operator-webhook' });
    }

    if (url.pathname !== '/webhook') {
      return new Response('Not found', { status: 404 });
    }

    // Meta's subscription handshake.
    if (request.method === 'GET') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge') ?? '';
      if (mode === 'subscribe' && env.VERIFY_TOKEN && token === env.VERIFY_TOKEN) {
        return new Response(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response('Forbidden', { status: 403 });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    const raw = await request.text();

    // Fail closed: without an app secret nothing can be verified, so nothing is processed.
    if (!env.APP_SECRET) {
      console.error('APP_SECRET is not set, refusing webhook traffic');
      return new Response('Not configured', { status: 503 });
    }

    const ok = await verifySignature(raw, request.headers.get('x-hub-signature-256'), env.APP_SECRET);
    if (!ok) return new Response('Bad signature', { status: 401 });

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return new Response('Bad json', { status: 400 });
    }

    // Answer Meta first: a slow webhook gets retried, and a retry must never book twice.
    ctx.waitUntil(handle(body, env));
    return new Response('ok', { status: 200 });
  },
};

async function handle(body, env) {
  const messages = extractMessages(body);
  for (const message of messages) {
    const isNew = await storeOnce(message, env);
    if (!isNew) continue;
    if (!env.ACCESS_TOKEN || !env.PHONE_NUMBER_ID) {
      console.log('stored only, no send credentials yet', message.id);
      continue;
    }
    try {
      await sendText(message.from, `وصلت رسالتك يا ${message.name || ''}`.trim(), env);
      await env.MESSAGES.prepare('UPDATE messages SET replied_at = ? WHERE id = ?')
        .bind(new Date().toISOString(), message.id)
        .run();
    } catch (error) {
      console.error('reply failed', message.id, error && error.message);
    }
  }
}

function extractMessages(body) {
  const out = [];
  const entries = body && body.entry ? body.entry : [];
  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const message of value.messages || []) {
        out.push({
          id: message.id,
          from: message.from,
          name: (value.contacts && value.contacts[0] && value.contacts[0].profile && value.contacts[0].profile.name) || '',
          type: message.type,
          text: (message.text && message.text.body) || '',
        });
      }
    }
  }
  return out;
}

async function storeOnce(message, env) {
  if (!env.MESSAGES) {
    // Handshake-only deploy: no D1 binding yet, so nothing is deduped.
    console.warn('no MESSAGES binding, dedupe disabled');
    return true;
  }
  const result = await env.MESSAGES.prepare(
    'INSERT OR IGNORE INTO messages (id, from_number, name, type, text, received_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(message.id, message.from, message.name, message.type, message.text, new Date().toISOString())
    .run();
  return Boolean(result.meta && result.meta.changes === 1);
}

async function sendText(to, text, env) {
  const response = await fetch(`${GRAPH}/${env.PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.ACCESS_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { body: text },
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`${response.status} ${detail.slice(0, 300)}`);
  }
  return response.json();
}

async function verifySignature(raw, header, secret) {
  if (!header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw));
  const expected = 'sha256=' + [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (expected.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

function json(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

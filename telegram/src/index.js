// Telegram bot for the booking operator.
// Same job as the WhatsApp worker, on a channel that needs no business review:
// a lead writes in, the bot qualifies (device, area, slot), and the request is
// recorded for the owner to approve. Arabic first, because the leads are Arabic.

const API = 'https://api.telegram.org';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return json({ ok: true, service: 'booking-operator-telegram', storage: env.DB ? 'd1' : 'memory' });
    }

    if (url.pathname !== '/telegram') return new Response('Not found', { status: 404 });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

    // Telegram sends this header on every call when a secret is registered with setWebhook.
    if (env.WEBHOOK_SECRET && request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
      return new Response('Forbidden', { status: 403 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response('Bad json', { status: 400 });
    }

    ctx.waitUntil(handle(update, env).catch((error) => console.error('handler failed', error && error.message)));
    return new Response('ok', { status: 200 });
  },

  // Daily cron: demo data does not live forever.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};

// ---------------------------------------------------------------- storage

const memory = {
  conversations: new Map(),
  updates: new Set(),
  leads: [],
  ownerNotices: { chats: new Set(), day: '', count: 0 },
};

// A public bot can be messaged by anyone, so the owner's Telegram is protected
// by two caps: one notice per chat, and a small number of new leads a day.
// The lead is still answered and the request is still saved; only the owner's
// notification is skipped once a cap is reached.
const DAILY_OWNER_CAP = 5;

function store(env) {
  if (!env.DB) return memoryStore();
  return d1Store(env);
}

function memoryStore() {
  return {
    async seen(updateId) {
      if (memory.updates.has(updateId)) return true;
      memory.updates.add(updateId);
      if (memory.updates.size > 500) memory.updates.clear();
      return false;
    },
    async get(chatId) {
      return memory.conversations.get(String(chatId)) || null;
    },
    async set(chatId, state, data) {
      memory.conversations.set(String(chatId), { state, data, updated_at: new Date().toISOString() });
    },
    async clear(chatId) {
      memory.conversations.delete(String(chatId));
    },
    async saveLead(lead) {
      memory.leads.push(lead);
    },
    async claimOwnerNotice(lead) {
      const today = new Date().toISOString().slice(0, 10);
      if (memory.ownerNotices.day !== today) {
        memory.ownerNotices.day = today;
        memory.ownerNotices.count = 0;
      }
      if (memory.ownerNotices.chats.has(String(lead.chat_id))) return false;
      if (memory.ownerNotices.count >= DAILY_OWNER_CAP) return false;
      memory.ownerNotices.chats.add(String(lead.chat_id));
      memory.ownerNotices.count += 1;
      return true;
    },
    durable: false,
  };
}

function d1Store(env) {
  return {
    async seen(updateId) {
      const result = await env.DB.prepare('INSERT OR IGNORE INTO updates (id, received_at) VALUES (?, ?)')
        .bind(String(updateId), new Date().toISOString())
        .run();
      return !(result.meta && result.meta.changes === 1);
    },
    async get(chatId) {
      const row = await env.DB.prepare('SELECT state, data FROM conversations WHERE chat_id = ?')
        .bind(String(chatId))
        .first();
      if (!row) return null;
      return { state: row.state, data: row.data ? JSON.parse(row.data) : {} };
    },
    async set(chatId, state, data) {
      await env.DB.prepare(
        'INSERT INTO conversations (chat_id, state, data, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(chat_id) DO UPDATE SET state = excluded.state, data = excluded.data, updated_at = excluded.updated_at'
      )
        .bind(String(chatId), state, JSON.stringify(data || {}), new Date().toISOString())
        .run();
    },
    async clear(chatId) {
      await env.DB.prepare('DELETE FROM conversations WHERE chat_id = ?').bind(String(chatId)).run();
    },
    async saveLead(lead) {
      await env.DB.prepare(
        'INSERT INTO leads (id, chat_id, name, name_source, device, area, slot, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          lead.id,
          lead.chat_id,
          lead.name,
          lead.name_source,
          lead.device,
          lead.area,
          lead.slot,
          lead.status,
          lead.created_at
        )
        .run();
    },
    async claimOwnerNotice(lead) {
      const chatId = String(lead.chat_id);
      const already = await env.DB.prepare(
        'SELECT 1 AS one FROM leads WHERE chat_id = ? AND notified_at IS NOT NULL LIMIT 1'
      )
        .bind(chatId)
        .first();
      if (already) return false;
      const dayStart = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';
      const row = await env.DB.prepare(
        'SELECT count(*) AS n FROM leads WHERE notified_at IS NOT NULL AND notified_at >= ?'
      )
        .bind(dayStart)
        .first();
      if (row && row.n >= DAILY_OWNER_CAP) return false;
      await env.DB.prepare('UPDATE leads SET notified_at = ? WHERE id = ?')
        .bind(new Date().toISOString(), lead.id)
        .run();
      return true;
    },
    durable: true,
  };
}

// ---------------------------------------------------------------- retention

// Demo data does not live forever: a daily cron deletes anything older than this.
const RETENTION_DAYS = 7;

async function cleanup(env) {
  if (!env.DB) return { skipped: true };
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM conversations WHERE updated_at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM leads WHERE created_at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM updates WHERE received_at < ?').bind(cutoff),
  ]);
  return { cutoff };
}

// ---------------------------------------------------------------- flow

const T = {
  notice:
    'تنبيه سريع: البوت ده تجريبي، اكتب بيانات وهمية، مفيش حجز حقيقي، وردودك ممكن تتخزن.',
  hello:
    'أهلاً بيك في صيانة التكييف 👋\nإيه المشكلة بالظبط؟\nمثال: التكييف مش مبرد / بينقط مية / مش شغال خالص',
  askArea: 'تمام. إنت في أنهي منطقة؟\nمثال: كفر هلال / أشمون / الباجور',
  askSlot: 'آخر حاجة، تحب الفني ييجي إمتى؟',
  askName: 'تمام. اسمك إيه؟',
  skipName: 'تخطي',
  needText: 'ابعتلي كلام مكتوب لو سمحت، عشان أقدر أساعدك.',
  done: (slot) => `اتسجل طلبك: ${slot}.\nالفني هيتواصل معاك لتأكيد الميعاد 🙏`,
  cancelled: 'تمام، لغيت الطلب. لو حبيت تبدأ من جديد ابعت /start',
  again: 'لو عايز تبدأ من جديد ابعت /start',
};

async function handle(update, env) {
  const s = store(env);

  if (update.update_id !== undefined) {
    const seen = await s.seen(update.update_id);
    if (seen) return;
  }

  if (update.callback_query) {
    return handleChoice(update.callback_query, env, s);
  }

  const message = update.message;
  if (!message) return;

  const chatId = message.chat && message.chat.id;
  const text = (message.text || '').trim();
  const name = [message.from && message.from.first_name, message.from && message.from.last_name].filter(Boolean).join(' ');

  if (!chatId) return;

  if (text === '/start' || text === '/restart') {
    await s.set(chatId, 'device', { name });
    await send(chatId, `${T.notice}\n\n${T.hello}`, env);
    return;
  }

  if (text === '/cancel') {
    await s.clear(chatId);
    await send(chatId, T.cancelled, env);
    return;
  }

  if (!text) {
    await send(chatId, T.needText, env);
    return;
  }

  const conversation = await s.get(chatId);
  const state = conversation ? conversation.state : 'device';
  const data = { ...(conversation ? conversation.data || {} : {}) };
  // The profile name is the fallback whenever the customer skips the name question.
  if (!data.name) data.name = name;

  // First contact that did not start with /start still gets the notice.
  if (!conversation) await send(chatId, T.notice, env);

  if (state === 'device') {
    await s.set(chatId, 'area', { ...data, device: text });
    await send(chatId, T.askArea, env);
    return;
  }

  if (state === 'area') {
    const slots = nextSlots();
    await s.set(chatId, 'name', { ...data, area: text, slots });
    await send(chatId, T.askName, env, { inline_keyboard: [[{ text: T.skipName, callback_data: 'skip:name' }]] });
    return;
  }

  if (state === 'name') {
    const slots = data.slots || nextSlots();
    await s.set(chatId, 'slot', { ...data, typed_name: text, name_source: 'typed', slots });
    await send(chatId, T.askSlot, env, slotMarkup(slots));
    return;
  }

  if (state === 'slot') {
    await send(chatId, T.askSlot + '\nاختار من الأزرار فوق، أو ابعت /cancel', env, slotMarkup(data.slots));
    return;
  }

  // Finished a request already: a new message starts a new one.
  await s.set(chatId, 'device', { name });
  await send(chatId, T.hello, env);
}

async function handleChoice(query, env, s) {
  const chatId = query.message && query.message.chat && query.message.chat.id;
  const dataId = query.data || '';
  if (!chatId) return;

  // The name question is optional: skipping keeps the Telegram profile name.
  if (dataId === 'skip:name') {
    const conversation = await s.get(chatId);
    if (!conversation || conversation.state !== 'name') {
      await answerCallback(query.id, env);
      return;
    }
    const data = conversation.data || {};
    const slots = data.slots || nextSlots();
    await s.set(chatId, 'slot', { ...data, name_source: 'profile', slots });
    await answerCallback(query.id, env);
    await send(chatId, T.askSlot, env, slotMarkup(slots));
    return;
  }

  if (!dataId.startsWith('slot:')) {
    await answerCallback(query.id, env);
    return;
  }

  const conversation = await s.get(chatId);
  if (!conversation || conversation.state !== 'slot') {
    await answerCallback(query.id, env, 'الطلب ده قديم، ابعت /start');
    return;
  }

  const index = Number(dataId.split(':')[1]);
  const data = conversation.data || {};
  const slot = (data.slots || [])[index];
  if (!slot) {
    await answerCallback(query.id, env, 'اختار ميعاد من الأزرار');
    return;
  }

  const lead = {
    id: `${chatId}-${Date.now()}`,
    chat_id: String(chatId),
    name: data.name_source === 'typed' ? data.typed_name || '' : data.name || '',
    name_source: data.name_source === 'typed' ? 'typed' : 'profile',
    device: data.device || '',
    area: data.area || '',
    slot: slot.label,
    status: 'pending_approval',
    created_at: new Date().toISOString(),
  };
  await s.saveLead(lead);
  await s.set(chatId, 'done', { ...data, slot: slot.label });
  await answerCallback(query.id, env);
  await send(chatId, T.done(slot.label), env);
  await notifyOwner(lead, env, s);
  console.log('lead', JSON.stringify(lead));
}

async function notifyOwner(lead, env, s) {
  if (!env.OWNER_CHAT_ID) return;
  const allowed = await s.claimOwnerNotice(lead);
  if (!allowed) {
    console.log('owner notice skipped by cap', lead.id);
    return;
  }
  const text = [
    'طلب جديد محتاج موافقتك:',
    `الجهاز: ${lead.device}`,
    `المنطقة: ${lead.area}`,
    `الميعاد: ${lead.slot}`,
    lead.name && lead.name_source === 'typed' ? `الاسم: ${lead.name}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  await send(env.OWNER_CHAT_ID, text, env, {
    inline_keyboard: [[{ text: 'موافق', callback_data: `approve:${lead.id}` }, { text: 'رفض', callback_data: `reject:${lead.id}` }]],
  });
}

// Two slots, tomorrow morning and tomorrow afternoon, Cairo wall clock.
function slotMarkup(slots) {
  return {
    inline_keyboard: (slots || []).map((slot, index) => [{ text: slot.label, callback_data: `slot:${index}` }]),
  };
}

function nextSlots() {
  const now = cairoWallClock(new Date());
  const out = [];
  for (const [hour, label] of [[11, '١١ الصبح'], [16, '٤ بعد الضهر']]) {
    const day = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    day.setHours(hour, 0, 0, 0);
    out.push({
      iso: day.toISOString(),
      label: `${formatDay(day)} — ${label}`,
    });
  }
  return out;
}

function cairoWallClock(date) {
  return new Date(date.toLocaleString('en-US', { timeZone: 'Africa/Cairo' }));
}

function formatDay(date) {
  return date.toLocaleDateString('ar-EG', { weekday: 'long', day: 'numeric', month: 'long' });
}

// ---------------------------------------------------------------- telegram api

async function send(chatId, text, env, replyMarkup) {
  if (!env.BOT_TOKEN) {
    console.log('no BOT_TOKEN yet, would have sent', chatId, text.slice(0, 40));
    return;
  }
  const body = { chat_id: chatId, text };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const response = await fetch(`${API}/bot${env.BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error('sendMessage failed', response.status, detail.slice(0, 300));
  }
}

async function answerCallback(callbackId, env, text) {
  if (!env.BOT_TOKEN) return;
  const body = { callback_query_id: callbackId };
  if (text) body.text = text;
  await fetch(`${API}/bot${env.BOT_TOKEN}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function json(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

export const __test = { nextSlots, cairoWallClock, memory, cleanup, RETENTION_DAYS };

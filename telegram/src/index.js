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

    // Same work the cron does, so a follow-up run can be triggered and checked on
    // demand. Guarded by the same secret the webhook uses.
    if (url.pathname === '/followups') {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (env.WEBHOOK_SECRET && request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
        return new Response('Forbidden', { status: 403 });
      }
      return json(await followUps(env, store(env)));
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

  // Hourly cron: drop demo data past the retention window, then run the follow-ups.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runFollowUps(env));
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
    async getLead(id) {
      return memory.leads.find((lead) => lead.id === String(id)) || null;
    },
    async setLeadStatus(id, status) {
      const lead = memory.leads.find((row) => row.id === String(id));
      if (lead) lead.status = status;
    },
    async setLeadCalendar(id, eventId) {
      const lead = memory.leads.find((row) => row.id === String(id));
      if (lead) lead.calendar_event_id = eventId;
    },
    async releaseOwnerNotice(id) {
      const lead = memory.leads.find((row) => row.id === String(id));
      if (!lead) return;
      memory.ownerNotices.chats.delete(String(lead.chat_id));
      if (memory.ownerNotices.count > 0) memory.ownerNotices.count -= 1;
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
      lead.notified_at = new Date().toISOString();
      return true;
    },
    async listStalePending(cutoff) {
      return memory.leads.filter(
        (lead) => lead.status === 'pending_approval' && lead.created_at <= cutoff && lead.notified_at && !lead.nudged_at
      );
    },
    async claimNudge(leadId) {
      const today = new Date().toISOString().slice(0, 10);
      if (memory.ownerNotices.day !== today) {
        memory.ownerNotices.day = today;
        memory.ownerNotices.count = 0;
      }
      if (memory.ownerNotices.count >= DAILY_OWNER_CAP) return false;
      const lead = memory.leads.find((row) => row.id === String(leadId));
      if (!lead || lead.nudged_at) return false;
      lead.nudged_at = new Date().toISOString();
      memory.ownerNotices.count += 1;
      return true;
    },
    async listDueReminders(nowIso, soonIso) {
      return memory.leads.filter(
        (lead) =>
          lead.status === 'approved' &&
          lead.slot_iso &&
          lead.slot_iso > nowIso &&
          lead.slot_iso <= soonIso &&
          !lead.reminded_at
      );
    },
    async markReminded(leadId, at) {
      const lead = memory.leads.find((row) => row.id === String(leadId));
      if (lead) lead.reminded_at = at;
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
        'INSERT INTO leads (id, chat_id, name, name_source, device, area, slot, slot_iso, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          lead.id,
          lead.chat_id,
          lead.name,
          lead.name_source,
          lead.device,
          lead.area,
          lead.slot,
          lead.slot_iso,
          lead.status,
          lead.created_at
        )
        .run();
    },
    async getLead(id) {
      const row = await env.DB.prepare('SELECT * FROM leads WHERE id = ?').bind(String(id)).first();
      return row || null;
    },
    async setLeadStatus(id, status) {
      await env.DB.prepare('UPDATE leads SET status = ? WHERE id = ?').bind(status, String(id)).run();
    },
    async setLeadCalendar(id, eventId) {
      await env.DB.prepare('UPDATE leads SET calendar_event_id = ? WHERE id = ?').bind(eventId, String(id)).run();
    },
    async releaseOwnerNotice(id) {
      await env.DB.prepare('UPDATE leads SET notified_at = NULL WHERE id = ?').bind(String(id)).run();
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
    async listStalePending(cutoff) {
      const result = await env.DB.prepare(
        "SELECT * FROM leads WHERE status = 'pending_approval' AND created_at <= ? AND notified_at IS NOT NULL AND nudged_at IS NULL ORDER BY created_at LIMIT 10"
      )
        .bind(cutoff)
        .all();
      return result.results || [];
    },
    async claimNudge(leadId) {
      const dayStart = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';
      const row = await env.DB.prepare('SELECT count(*) AS n FROM leads WHERE notified_at >= ? OR nudged_at >= ?')
        .bind(dayStart, dayStart)
        .first();
      if (row && row.n >= DAILY_OWNER_CAP) return false;
      await env.DB.prepare('UPDATE leads SET nudged_at = ? WHERE id = ?')
        .bind(new Date().toISOString(), String(leadId))
        .run();
      return true;
    },
    async listDueReminders(nowIso, soonIso) {
      const result = await env.DB.prepare(
        "SELECT * FROM leads WHERE status = 'approved' AND slot_iso IS NOT NULL AND slot_iso > ? AND slot_iso <= ? AND reminded_at IS NULL ORDER BY slot_iso LIMIT 10"
      )
        .bind(nowIso, soonIso)
        .all();
      return result.results || [];
    },
    async markReminded(leadId, at) {
      await env.DB.prepare('UPDATE leads SET reminded_at = ? WHERE id = ?').bind(at, String(leadId)).run();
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

// ---------------------------------------------------------------- follow-ups

// Two nudges that only make sense on a real deployment: the owner is poked when a
// request sits unanswered, and the customer is reminded before their slot. Both
// are off unless FOLLOWUPS is "on", so the public demo messages nobody unprompted.
const NUDGE_AFTER_HOURS = 4;
const REMIND_WITHIN_HOURS = 3;

async function followUps(env, s) {
  if (env.FOLLOWUPS !== 'on') return { skipped: 'off' };
  const now = new Date();
  const nudged = await nudgeOwner(env, s, now);
  const reminded = await remindCustomers(env, s, now);
  return { nudged, reminded };
}

async function nudgeOwner(env, s, now) {
  if (!env.OWNER_CHAT_ID) return 0;
  const cutoff = new Date(now.getTime() - NUDGE_AFTER_HOURS * 3600 * 1000).toISOString();
  const stale = await s.listStalePending(cutoff);
  let sent = 0;
  for (const lead of stale) {
    // Same daily cap as a new lead: the owner never gets more than DAILY_OWNER_CAP
    // messages a day out of this bot, nudges included.
    if (!(await s.claimNudge(lead.id))) break;
    await send(env.OWNER_CHAT_ID, `لسه مستني ردك على الطلب ده:\n${leadCardText(lead)}`, env, {
      inline_keyboard: [
        [
          { text: 'موافق', callback_data: `approve:${lead.id}` },
          { text: 'رفض', callback_data: `reject:${lead.id}` },
        ],
      ],
    });
    sent += 1;
  }
  return sent;
}

async function remindCustomers(env, s, now) {
  const soon = new Date(now.getTime() + REMIND_WITHIN_HOURS * 3600 * 1000).toISOString();
  const due = await s.listDueReminders(now.toISOString(), soon);
  let sent = 0;
  for (const lead of due) {
    await s.markReminded(lead.id, now.toISOString());
    await send(lead.chat_id, T.reminder(lead.slot), env);
    sent += 1;
  }
  return sent;
}

async function runFollowUps(env) {
  const result = await cleanup(env).catch((error) => ({ failed: error && error.message }));
  return { cleanup: result, ...(await followUps(env, store(env))) };
}

// ---------------------------------------------------------------- flow

const T = {
  notice:
    'تنبيه سريع: البوت ده تجريبي، اكتب بيانات وهمية، المواعيد بتتسجل في تقويم تجريبي، وردودك ممكن تتخزن.',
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
  slotTaken: (slot) => `الميعاد اللي اخترته مش متاح للأسف 🙏\nتحب الفني ييجي ${slot}؟`,
  noOtherSlot: 'الميعاد اللي اخترته مش متاح للأسف 🙏\nهنتواصل معاك نحدد ميعاد تاني.',
  reminder: (slot) => `تذكير: الفني جاي ${slot}.\nلو الميعاد مش مناسب ابعت /cancel`,
  confirmed: (slot) => `الميعاد اتأكد ✅\n${slot}\nلو محتاج تلغي ابعت /cancel`,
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

  if (dataId.startsWith('approve:') || dataId.startsWith('reject:')) {
    return decide(dataId, query, env, s);
  }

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
    slot_iso: slot.iso,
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
  await send(env.OWNER_CHAT_ID, leadCardText(lead), env, {
    inline_keyboard: [[{ text: 'موافق', callback_data: `approve:${lead.id}` }, { text: 'رفض', callback_data: `reject:${lead.id}` }]],
  });
}

function leadCardText(lead, outcome) {
  return [
    'طلب جديد محتاج موافقتك:',
    `الجهاز: ${lead.device}`,
    `المنطقة: ${lead.area}`,
    `الميعاد: ${lead.slot}`,
    lead.name && lead.name_source === 'typed' ? `الاسم: ${lead.name}` : '',
    outcome || '',
  ]
    .filter(Boolean)
    .join('\n');
}

// ---------------------------------------------------------- owner decision

// Only the owner's own chat may decide: a lead id is guessable, so the sender is
// checked, not just the callback data. A lead is decided once; the buttons are
// removed from the card as soon as it is.
async function decide(dataId, query, env, s) {
  const [action, leadId] = dataId.split(':');
  const from = query.from && String(query.from.id);
  if (!env.OWNER_CHAT_ID || from !== String(env.OWNER_CHAT_ID)) {
    await answerCallback(query.id, env, 'الأزرار دي لصاحب الشغل بس');
    return;
  }
  const lead = await s.getLead(leadId);
  if (!lead) {
    await answerCallback(query.id, env, 'الطلب مش موجود');
    return;
  }
  if (lead.status !== 'pending_approval') {
    await answerCallback(query.id, env, 'الطلب ده اتحسم قبل كده');
    return;
  }
  const rejected = action === 'reject';
  await s.setLeadStatus(lead.id, rejected ? 'rejected' : 'approved');
  await answerCallback(query.id, env, rejected ? 'تم الرفض' : 'تمت الموافقة');
  if (rejected) {
    await settleOwnerCard(query, lead, rejected, env);
    // The owner sent the customer back for another slot, so the next request
    // from this chat has to reach him again despite the one-notice-per-chat cap.
    await s.releaseOwnerNotice(lead.id);
    await offerOtherSlot(lead, env, s);
    return;
  }
  // An approval is the booking, so it goes into the calendar before anyone is told.
  const event = await createCalendarEvent(lead, env);
  if (event.id) await s.setLeadCalendar(lead.id, event.id);
  await settleOwnerCard(query, lead, rejected, env, event);
  // The cap is there to stop strangers flooding him, not to swallow a second
  // job from a customer he already accepted, so an approval frees the chat.
  await s.releaseOwnerNotice(lead.id);
  await send(lead.chat_id, T.confirmed(lead.slot), env);
}

async function settleOwnerCard(query, lead, rejected, env, event) {
  const message = query.message || {};
  const chatId = message.chat && message.chat.id;
  if (!chatId || !message.message_id) return;
  let outcome;
  if (rejected) outcome = '❌ اترفض';
  else if (event && event.id) outcome = '✅ اتوافق عليه واتسجل في التقويم';
  else outcome = '✅ اتوافق عليه، بس التقويم مسجلهوش — راجعه بإيدك';
  const text = leadCardText(lead, outcome);
  await editText(chatId, message.message_id, text, env);
}

async function offerOtherSlot(lead, env, s) {
  const conversation = await s.get(lead.chat_id);
  const data = (conversation && conversation.data) || {};
  const slots = data.slots || [];
  const otherIndex = slots.findIndex((slot) => slot.label !== lead.slot);
  if (otherIndex === -1) {
    await send(lead.chat_id, T.noOtherSlot, env);
    return;
  }
  const other = slots[otherIndex];
  await s.set(lead.chat_id, 'slot', data);
  await send(lead.chat_id, T.slotTaken(other.label), env, {
    inline_keyboard: [[{ text: other.label, callback_data: `slot:${otherIndex}` }]],
  });
}

// ---------------------------------------------------------------- calendar

// A real Calendar API write with a service account key: sign a JWT, trade it for
// a token, post the event. The key lives in a Worker secret, never in the repo.
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';

async function createCalendarEvent(lead, env) {
  const account = serviceAccount(env);
  if (!account || !env.GOOGLE_CALENDAR_ID) {
    console.log('calendar not configured, approving without an event', lead.id);
    return { skipped: 'not configured' };
  }
  if (!lead.slot_iso) return { failed: 'lead has no slot time' };
  try {
    const token = await googleToken(env, account);
    if (!token) return { failed: 'no access token' };
    const start = new Date(lead.slot_iso);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const body = {
      summary: `صيانة تكييف — ${lead.area}`,
      description: [
        lead.name ? `الاسم: ${lead.name}` : '',
        `المنطقة: ${lead.area}`,
        `الجهاز: ${lead.device}`,
        `الطلب: ${lead.id}`,
      ]
        .filter(Boolean)
        .join('\n'),
      start: { dateTime: start.toISOString(), timeZone: 'Africa/Cairo' },
      end: { dateTime: end.toISOString(), timeZone: 'Africa/Cairo' },
      extendedProperties: { private: { lead_id: String(lead.id) } },
    };
    const response = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(env.GOOGLE_CALENDAR_ID)}/events`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('calendar insert failed', response.status, data && data.error && data.error.message);
      return { failed: String(response.status) };
    }
    return { id: data.id, html_link: data.htmlLink };
  } catch (error) {
    console.error('calendar insert threw', error && error.message);
    return { failed: 'exception' };
  }
}

// The key can arrive as the service account JSON exactly as Google exports it, or
// as a bare PEM. The email comes from the JSON when it is there.
function serviceAccount(env) {
  const raw = String(env.GOOGLE_SA_KEY || '').trim();
  if (!raw) return null;
  let key = raw;
  let email = env.GOOGLE_SA_EMAIL || '';
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      key = parsed.private_key || '';
      email = email || parsed.client_email || '';
    } catch (error) {
      console.error('service account key is not valid JSON', error && error.message);
      return null;
    }
  }
  if (!key) return null;
  return { key, email };
}

async function googleToken(env, account) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlString(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64urlString(
    JSON.stringify({
      iss: account.email,
      scope: CALENDAR_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const key = await importPrivateKey(account.key);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claims}`));
  const assertion = `${header}.${claims}.${b64urlBytes(new Uint8Array(signature))}`;
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('google token failed', response.status, data && data.error);
    return null;
  }
  return data.access_token || null;
}

async function importPrivateKey(pem) {
  const body = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

function b64urlBytes(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlString(text) {
  return b64urlBytes(new TextEncoder().encode(text));
}

// Two slots, tomorrow morning and tomorrow afternoon, Cairo wall clock.
function slotMarkup(slots) {
  return {
    inline_keyboard: (slots || []).map((slot, index) => [{ text: slot.label, callback_data: `slot:${index}` }]),
  };
}

function nextSlots() {
  const out = [];
  const tomorrow = addDays(cairoDateParts(new Date()), 1);
  for (const [hour, label] of [[11, '١١ الصبح'], [16, '٤ بعد الضهر']]) {
    const instant = cairoInstant(tomorrow, hour);
    out.push({
      // The real instant for a Cairo wall-clock hour, so the calendar and the
      // reminders agree with the label whatever timezone the runtime is in.
      iso: instant.toISOString(),
      label: `${formatDay(instant)} — ${label}`,
    });
  }
  return out;
}

function cairoDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date)
    .reduce((acc, part) => ({ ...acc, [part.type]: part.value }), {});
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

function addDays({ year, month, day }, days) {
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function cairoOffsetMinutes(instant) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
    .formatToParts(instant)
    .reduce((acc, part) => ({ ...acc, [part.type]: part.value }), {});
  const wall = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute)
  );
  return (wall - instant.getTime()) / 60000;
}

function cairoInstant(day, hour) {
  const naive = Date.UTC(day.year, day.month - 1, day.day, hour, 0, 0);
  let instant = new Date(naive - cairoOffsetMinutes(new Date(naive)) * 60000);
  // Second pass in case the offset changes between the guess and the real instant.
  instant = new Date(naive - cairoOffsetMinutes(instant) * 60000);
  return instant;
}

function formatDay(instant) {
  return new Intl.DateTimeFormat('ar-EG', {
    timeZone: 'Africa/Cairo',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(instant);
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

async function editText(chatId, messageId, text, env) {
  if (!env.BOT_TOKEN) return;
  await fetch(`${API}/bot${env.BOT_TOKEN}/editMessageText`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, text }),
  });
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

export const __test = { nextSlots, cairoInstant, memory, cleanup, followUps, memoryStore, createCalendarEvent, RETENTION_DAYS };

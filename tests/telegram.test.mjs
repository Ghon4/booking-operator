import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import worker, { __test } from '../telegram/src/index.js';

// A throwaway service account key, only so the JWT signing path runs for real.
const TEST_SA_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;
const CALENDAR_ID = 'cal-123@group.calendar.google.com';

function calendarEnv(extra = {}) {
  return makeEnv({
    OWNER_CHAT_ID: 999,
    GOOGLE_SA_EMAIL: 'booking-operator@demo.iam.gserviceaccount.com',
    GOOGLE_SA_KEY: TEST_SA_KEY,
    GOOGLE_CALENDAR_ID: CALENDAR_ID,
    ...extra,
  });
}

const SECRET = 'hook-secret';
let calls = [];

function makeEnv(extra = {}) {
  return { BOT_TOKEN: 'bot-token', WEBHOOK_SECRET: SECRET, ...extra };
}

async function deliver(env, update, secret = SECRET) {
  let work;
  const response = await worker.fetch(
    new Request('https://t.example/telegram', {
      method: 'POST',
      body: JSON.stringify(update),
      headers: { 'x-telegram-bot-api-secret-token': secret },
    }),
    env,
    { waitUntil(promise) { work = promise; } }
  );
  if (work) await work;
  return response;
}

function message(updateId, text, chatId = 555) {
  return { update_id: updateId, message: { message_id: updateId, from: { first_name: 'Mohamed' }, chat: { id: chatId, type: 'private' }, text } };
}

async function fullFlow(env, chatId, base) {
  await deliver(env, message(base, '/start', chatId));
  await deliver(env, message(base + 1, 'التكييف مش مبرد', chatId));
  await deliver(env, message(base + 2, 'كفر هلال', chatId));
  await deliver(env, message(base + 3, 'محمد', chatId));
  await deliver(env, {
    update_id: base + 4,
    callback_query: { id: `cb${base}`, data: 'slot:0', message: { chat: { id: chatId } }, from: { first_name: 'Lead' } },
  });
}

function ownerCallback(updateId, data, messageId = 77, fromId = 999) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb${updateId}`,
      data,
      message: { chat: { id: 999 }, message_id: messageId },
      from: { id: fromId, first_name: 'Owner' },
    },
  };
}

function ownerCalls() {
  return calls.filter((call) => /sendMessage$/.test(call.url) && call.body && String(call.body.chat_id) === '999');
}

test.beforeEach(() => {
  calls = [];
  __test.memory.conversations.clear();
  __test.memory.updates.clear();
  __test.memory.leads.length = 0;
  __test.memory.ownerNotices.chats.clear();
  __test.memory.ownerNotices.count = 0;
  __test.memory.ownerNotices.day = '';
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: options && options.body ? JSON.parse(options.body) : null });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
});

test('health reports memory storage when there is no D1', async () => {
  const response = await worker.fetch(new Request('https://t.example/health'), makeEnv(), { waitUntil() {} });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.storage, 'memory');
});

test('a wrong secret header is refused', async () => {
  const response = await deliver(makeEnv(), message(1, '/start'), 'wrong');
  assert.equal(response.status, 403);
});

test('/start asks the first qualifying question', async () => {
  await deliver(makeEnv(), message(1, '/start'));
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sendMessage$/);
  assert.match(calls[0].body.text, /إيه المشكلة/);
});

test('the area answer asks for a name, with a skip button', async () => {
  const env = makeEnv();
  await deliver(env, message(1, '/start'));
  await deliver(env, message(2, 'التكييف مش مبرد'));
  await deliver(env, message(3, 'كفر هلال'));
  const last = calls[calls.length - 1];
  assert.match(last.body.text, /اسمك إيه/);
  assert.equal(last.body.reply_markup.inline_keyboard[0][0].callback_data, 'skip:name');
});

test('a typed name leads on to the two slots', async () => {
  const env = makeEnv();
  await deliver(env, message(1, '/start'));
  await deliver(env, message(2, 'التكييف مش مبرد'));
  await deliver(env, message(3, 'كفر هلال'));
  await deliver(env, message(4, 'محمد'));
  const last = calls[calls.length - 1];
  assert.match(last.body.text, /الفني ييجي إمتى/);
  assert.equal(last.body.reply_markup.inline_keyboard.length, 2);
});

test('skipping the name still offers the two slots', async () => {
  const env = makeEnv();
  await deliver(env, message(1, '/start'));
  await deliver(env, message(2, 'التكييف مش مبرد'));
  await deliver(env, message(3, 'كفر هلال'));
  await deliver(env, {
    update_id: 4,
    callback_query: { id: 'skipcb', data: 'skip:name', message: { chat: { id: 555 } }, from: { first_name: 'Lead' } },
  });
  const last = calls[calls.length - 1];
  assert.match(last.body.text, /الفني ييجي إمتى/);
  assert.equal(last.body.reply_markup.inline_keyboard.length, 2);
});

test('choosing a slot records a lead and confirms to the lead', async () => {
  const env = makeEnv();
  await deliver(env, message(1, '/start'));
  await deliver(env, message(2, 'التكييف مش مبرد'));
  await deliver(env, message(3, 'كفر هلال'));
  await deliver(env, message(4, 'محمد'));
  const conversation = __test.memory.conversations.get('555');
  const label = conversation.data.slots[0].label;

  await deliver(env, {
    update_id: 5,
    callback_query: { id: 'cb1', data: 'slot:0', message: { chat: { id: 555 } }, from: { first_name: 'Mohamed' } },
  });

  assert.equal(__test.memory.leads.length, 1);
  assert.equal(__test.memory.leads[0].status, 'pending_approval');
  assert.equal(__test.memory.leads[0].name, 'محمد');
  assert.equal(__test.memory.leads[0].name_source, 'typed');
  assert.equal(__test.memory.leads[0].area, 'كفر هلال');
  assert.equal(__test.memory.leads[0].device, 'التكييف مش مبرد');
  const confirmation = calls.filter((call) => /sendMessage$/.test(call.url)).pop();
  assert.match(confirmation.body.text, /اتسجل طلبك/);
  assert.ok(confirmation.body.text.includes(label));
});

test('a repeated update id is handled once', async () => {
  const env = makeEnv();
  await deliver(env, message(7, '/start'));
  const afterFirst = calls.length;
  await deliver(env, message(7, '/start'));
  assert.equal(calls.length, afterFirst);
});

test('a non-text message asks for text', async () => {
  const env = makeEnv();
  await deliver(env, { update_id: 9, message: { message_id: 9, from: { first_name: 'Mohamed' }, chat: { id: 555 }, voice: { file_id: 'x' } } });
  const last = calls[calls.length - 1];
  assert.match(last.body.text, /كلام مكتوب/);
});

test('the owner is told once per chat', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  await fullFlow(env, 1001, 200);
  assert.equal(ownerCalls().length, 1);
  assert.equal(__test.memory.leads.length, 2);
});

test("an approval frees the chat, so the same customer's next request still reaches the owner", async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  const first = __test.memory.leads[0];

  await deliver(env, ownerCallback(200, `approve:${first.id}`));
  assert.equal(first.status, 'approved');
  assert.equal(ownerCalls().length, 1);

  await fullFlow(env, 1001, 300);
  assert.equal(__test.memory.leads.length, 2);
  assert.equal(ownerCalls().length, 2, 'the second request from the same chat reaches the owner');
  assert.match(ownerCalls()[1].body.text, /طلب جديد/);
});

test('owner notices stop at the daily cap but leads are still saved', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  for (let i = 0; i < 7; i += 1) await fullFlow(env, 2000 + i, 300 + i * 10);
  assert.equal(ownerCalls().length, 5);
  assert.equal(__test.memory.leads.length, 7);
});

test('the owner card carries the name the customer typed', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  assert.equal(__test.memory.leads[0].name, 'محمد');
  assert.equal(__test.memory.leads[0].name_source, 'typed');
  assert.match(ownerCalls()[0].body.text, /الاسم: محمد/);
});

test('a skipped name falls back to the profile name, and the card does not pretend it was typed', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await deliver(env, message(1, '/start', 1002));
  await deliver(env, message(2, 'التكييف مش مبرد', 1002));
  await deliver(env, message(3, 'كفر هلال', 1002));
  await deliver(env, {
    update_id: 4,
    callback_query: { id: 'skip1', data: 'skip:name', message: { chat: { id: 1002 } }, from: { first_name: 'Mohamed' } },
  });
  await deliver(env, {
    update_id: 5,
    callback_query: { id: 'cb5', data: 'slot:0', message: { chat: { id: 1002 } }, from: { first_name: 'Mohamed' } },
  });
  assert.equal(__test.memory.leads[0].name, 'Mohamed');
  assert.equal(__test.memory.leads[0].name_source, 'profile');
  assert.equal(ownerCalls().length, 1);
  assert.doesNotMatch(ownerCalls()[0].body.text, /الاسم/);
});

test('rejecting a lead tells the customer the slot is gone and offers the other one', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];
  const other = __test.memory.conversations.get('1001').data.slots[1].label;

  await deliver(env, ownerCallback(200, `reject:${lead.id}`));

  assert.equal(lead.status, 'rejected');
  const edited = calls.filter((call) => /editMessageText$/.test(call.url));
  assert.equal(edited.length, 1);
  assert.match(edited[0].body.text, /اترفض/);
  assert.equal(edited[0].body.reply_markup, undefined);

  const toCustomer = calls.filter((call) => /sendMessage$/.test(call.url) && String(call.body.chat_id) === '1001');
  const last = toCustomer[toCustomer.length - 1];
  assert.match(last.body.text, /مش متاح/);
  assert.ok(last.body.text.includes(other));
  assert.equal(last.body.reply_markup.inline_keyboard[0][0].callback_data, 'slot:1');
  assert.equal(__test.memory.conversations.get('1001').state, 'slot');
});

test('the customer can pick the other slot after a reject, and the owner hears about it', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];

  await deliver(env, ownerCallback(200, `reject:${lead.id}`));
  await deliver(env, {
    update_id: 201,
    callback_query: { id: 'cb201', data: 'slot:1', message: { chat: { id: 1001 } }, from: { first_name: 'Lead' } },
  });

  assert.equal(__test.memory.leads.length, 2);
  assert.equal(__test.memory.leads[1].status, 'pending_approval');
  assert.equal(__test.memory.leads[1].name, 'محمد');
  assert.equal(ownerCalls().length, 2);
});

test('a tap from another chat cannot decide a lead', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];

  await deliver(env, ownerCallback(200, `reject:${lead.id}`, 77, 555));

  assert.equal(lead.status, 'pending_approval');
  assert.equal(calls.filter((call) => /editMessageText$/.test(call.url)).length, 0);
});

test('a lead is decided once', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];

  await deliver(env, ownerCallback(200, `reject:${lead.id}`));
  await deliver(env, ownerCallback(201, `approve:${lead.id}`));

  assert.equal(lead.status, 'rejected');
  assert.equal(calls.filter((call) => /editMessageText$/.test(call.url)).length, 1);
});

test('follow-ups stay off unless they are switched on, and a stale lead nudges the owner once', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];
  lead.created_at = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
  const store = __test.memoryStore();

  const off = await __test.followUps(makeEnv({ OWNER_CHAT_ID: 999 }), store);
  assert.equal(off.skipped, 'off');
  assert.equal(ownerCalls().length, 1);

  const on = await __test.followUps(makeEnv({ OWNER_CHAT_ID: 999, FOLLOWUPS: 'on' }), store);
  assert.equal(on.nudged, 1);
  assert.equal(ownerCalls().length, 2);
  assert.match(ownerCalls()[1].body.text, /لسه مستني/);
  assert.equal(ownerCalls()[1].body.reply_markup.inline_keyboard[0][1].callback_data, `reject:${lead.id}`);

  const again = await __test.followUps(makeEnv({ OWNER_CHAT_ID: 999, FOLLOWUPS: 'on' }), store);
  assert.equal(again.nudged, 0);
  assert.equal(ownerCalls().length, 2);
});

test('the owner nudge stays inside the daily cap', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  __test.memory.leads[0].created_at = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
  __test.memory.ownerNotices.count = 5;

  const result = await __test.followUps(makeEnv({ OWNER_CHAT_ID: 999, FOLLOWUPS: 'on' }), __test.memoryStore());

  assert.equal(result.nudged, 0);
  assert.equal(ownerCalls().length, 1);
});

test('an approved lead gets one reminder before its slot', async () => {
  const env = makeEnv({ OWNER_CHAT_ID: 999 });
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];
  lead.status = 'approved';
  lead.slot_iso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const store = __test.memoryStore();

  const first = await __test.followUps(makeEnv({ OWNER_CHAT_ID: 999, FOLLOWUPS: 'on' }), store);
  assert.equal(first.reminded, 1);
  const toCustomer = calls.filter((call) => /sendMessage$/.test(call.url) && String(call.body.chat_id) === '1001');
  assert.match(toCustomer[toCustomer.length - 1].body.text, /تذكير/);

  const second = await __test.followUps(makeEnv({ OWNER_CHAT_ID: 999, FOLLOWUPS: 'on' }), store);
  assert.equal(second.reminded, 0);
});

test('approving a lead writes the event to the calendar and confirms to the customer', async () => {
  const env = calendarEnv();
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];
  const seen = [];
  globalThis.fetch = async (url, options) => {
    const u = String(url);
    const raw = options && options.body ? String(options.body) : null;
    seen.push({ url: u, body: raw && raw.startsWith('{') ? JSON.parse(raw) : raw });
    if (u.includes('oauth2.googleapis.com')) return new Response(JSON.stringify({ access_token: 'tok-1' }), { status: 200 });
    if (u.includes('/calendar/v3/calendars/')) {
      return new Response(JSON.stringify({ id: 'evt-1', htmlLink: 'https://calendar.google.com/event?eid=evt-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await deliver(env, ownerCallback(200, `approve:${lead.id}`));

  assert.equal(lead.status, 'approved');
  assert.equal(lead.calendar_event_id, 'evt-1');
  const insert = seen.find((call) => call.url.includes('/calendar/v3/calendars/'));
  assert.ok(insert.url.includes(encodeURIComponent(CALENDAR_ID)));
  assert.match(insert.body.summary, /كفر هلال/);
  assert.equal(insert.body.start.timeZone, 'Africa/Cairo');
  assert.match(insert.body.description, /الاسم: محمد/);
  assert.equal(insert.body.extendedProperties.private.lead_id, lead.id);
  assert.ok(insert.url.startsWith('https://www.googleapis.com/'));

  const toCustomer = seen.filter((call) => /sendMessage$/.test(call.url) && String(call.body.chat_id) === '1001');
  assert.match(toCustomer[toCustomer.length - 1].body.text, /اتأكد/);
  const edited = seen.find((call) => /editMessageText$/.test(call.url));
  assert.match(edited.body.text, /واتسجل في التقويم/);
});

test('a failed calendar write still approves the lead, warns on the card, and tells the customer', async () => {
  const env = calendarEnv();
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];
  const seen = [];
  globalThis.fetch = async (url, options) => {
    const u = String(url);
    const raw = options && options.body ? String(options.body) : null;
    seen.push({ url: u, body: raw && raw.startsWith('{') ? JSON.parse(raw) : raw });
    if (u.includes('oauth2.googleapis.com')) return new Response(JSON.stringify({ access_token: 'tok-1' }), { status: 200 });
    if (u.includes('/calendar/v3/calendars/')) return new Response(JSON.stringify({ error: { message: 'no' } }), { status: 403 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await deliver(env, ownerCallback(200, `approve:${lead.id}`));

  assert.equal(lead.status, 'approved');
  assert.equal(lead.calendar_event_id, undefined);
  const edited = seen.find((call) => /editMessageText$/.test(call.url));
  assert.match(edited.body.text, /مسجلهوش/);
  const toCustomer = seen.filter((call) => /sendMessage$/.test(call.url) && String(call.body.chat_id) === '1001');
  assert.match(toCustomer[toCustomer.length - 1].body.text, /اتأكد/);
});

test('the service account JSON from Google works as-is, and its client_email signs the JWT', async () => {
  const env = makeEnv({
    OWNER_CHAT_ID: 999,
    GOOGLE_SA_KEY: JSON.stringify({
      type: 'service_account',
      client_email: 'json-sa@demo.iam.gserviceaccount.com',
      private_key: TEST_SA_KEY,
    }),
    GOOGLE_CALENDAR_ID: CALENDAR_ID,
  });
  await fullFlow(env, 1001, 100);
  const lead = __test.memory.leads[0];
  const seen = [];
  globalThis.fetch = async (url, options) => {
    const u = String(url);
    const raw = options && options.body ? String(options.body) : null;
    seen.push({ url: u, body: raw && raw.startsWith('{') ? JSON.parse(raw) : raw });
    if (u.includes('oauth2.googleapis.com')) return new Response(JSON.stringify({ access_token: 'tok-1' }), { status: 200 });
    if (u.includes('/calendar/v3/calendars/')) {
      return new Response(JSON.stringify({ id: 'evt-json', htmlLink: 'https://calendar.google.com/event?eid=evt-json' }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await deliver(env, ownerCallback(200, `approve:${lead.id}`));

  assert.equal(lead.calendar_event_id, 'evt-json');
  const tokenCall = seen.find((call) => call.url.includes('oauth2.googleapis.com'));
  const assertion = new URLSearchParams(tokenCall.body).get('assertion');
  const payload = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString());
  assert.equal(payload.iss, 'json-sa@demo.iam.gserviceaccount.com');
  assert.equal(payload.scope, 'https://www.googleapis.com/auth/calendar.events');
});

test('slot times are the real Cairo instants, not the wall clock read as UTC', () => {
  const slots = __test.nextSlots();
  const clock = (iso) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hour12: false }).format(
      new Date(iso)
    );
  assert.equal(clock(slots[0].iso), '11:00');
  assert.equal(clock(slots[1].iso), '16:00');
});

test('slots are tomorrow, Cairo time, two of them', () => {
  const slots = __test.nextSlots();
  assert.equal(slots.length, 2);
  assert.ok(slots[0].label.length > 4);
  assert.ok(new Date(slots[0].iso) > new Date(slots[1].iso) - 24 * 60 * 60 * 1000);
});

test('the first reply carries the demo notice', async () => {
  await deliver(makeEnv(), message(1, '/start'));
  const first = calls[0].body.text;
  assert.match(first, /تجريبي/);
  assert.match(first, /المواعيد بتتسجل في تقويم تجريبي/);
  assert.match(first, /تتخزن/);
});

test('cleanup deletes rows older than the retention window', async () => {
  const statements = [];
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            statements.push({ sql, args });
            return { sql, args };
          },
        };
      },
      async batch(list) {
        assert.equal(list.length, 3);
      },
    },
  };
  const before = Date.now();
  const result = await __test.cleanup(env);
  assert.equal(statements.length, 3);
  for (const statement of statements) {
    assert.match(statement.sql, /^DELETE FROM (conversations|leads|updates) WHERE/);
    assert.equal(statement.args[0], result.cutoff);
  }
  const expected = before - __test.RETENTION_DAYS * 24 * 60 * 60 * 1000;
  assert.ok(Math.abs(new Date(result.cutoff).getTime() - expected) < 5000);
});

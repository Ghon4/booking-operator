# booking-operator

**Try it: [t.me/booking_operator_bot](https://t.me/booking_operator_bot) and send `/start`.**
It replies in Egyptian Arabic, asks what the problem is, which area, and their name, then
offers two slots. Twenty seconds, nothing to install.

<img src="docs/demo.png" width="320" alt="The bot asking for the problem, the area and the name, offering two slots, and the owner card with the typed name">

A booking bot for a small AC maintenance business. A lead writes in, the bot asks what the
problem is, which area they are in, and offers two slots. When the lead picks one, the
request is saved as pending and the owner gets a message with approve and reject buttons.
Nothing is confirmed to the customer until the owner approves.

Two channels, two separate Workers, no shared code or storage between them:

```
telegram/   Telegram bot, live today
worker/     WhatsApp Cloud API webhook, deployed but waiting on the Meta app
tests/      node --test, no network needed
```

Telegram went first because Meta's developer signup is blocked by a new-device check on my
phone and my computer. Only the Telegram side is switched on. The WhatsApp webhook is built
and documented below, but it answers Meta's verification handshake and nothing more until a
Meta app exists.

## Telegram bot

Bot: `@booking_operator_bot`. Worker: `booking-operator-telegram`.

The flow, all in Egyptian Arabic:

1. The lead sends `/start` (or any message). The bot answers with one short line first: this
   is a demo, use fictional details, nothing is actually booked, and replies may be stored.
   Then it asks what the problem is.
2. The lead describes it. The bot asks which area.
3. The lead answers. The bot asks for their name in one short line, with a skip button.
4. If they type a name, that is the name the owner sees. If they skip, the booking still goes
   through and the owner card leaves the name out. Either way the Telegram profile name is
   kept as a fallback, and the row records which one it was (`name_source`: `typed` or
   `profile`) so a profile name is never presented as one the customer typed.
5. The bot offers two buttons: tomorrow at 11:00 and tomorrow at 16:00, Cairo time.
6. The lead picks one. The request is saved with status `pending_approval` and the lead is
   told the technician will call to confirm.
7. If `OWNER_CHAT_ID` is set, the owner gets the request with approve and reject buttons. That
   message only ever goes to `OWNER_CHAT_ID`. It is never sent to the newest chat, or to the
   chat that just booked.

`/cancel` clears the conversation.

Storage is D1 database `booking-operator-telegram`, bound as `DB`:

- `updates` holds every Telegram `update_id`, so a retried update is handled once.
- `conversations` holds the current step and the answers so far for each chat.
- `leads` holds the finished requests, including whether the name was typed by the customer
  or fell back to their Telegram profile.

Because the conversation lives in the database and not in the Worker, a deploy or a restart
does not lose a lead mid conversation.

A daily cron (03:00 UTC) deletes everything older than seven days from all three tables, so a
public demo does not keep a stranger's details around.

Secrets:

| Name | What it is |
| --- | --- |
| `BOT_TOKEN` | The token BotFather gives for the bot |
| `WEBHOOK_SECRET` | A random string, also passed to `setWebhook`, checked on every POST |
| `OWNER_CHAT_ID` | Optional. The chat id that receives approval requests |

Deploy:

```
cd telegram
npx wrangler d1 execute booking-operator-telegram --remote --file=schema.sql
npx wrangler deploy
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put OWNER_CHAT_ID        # optional
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -d "url=https://booking-operator-telegram.<subdomain>.workers.dev/telegram" \
  -d "secret_token=<WEBHOOK_SECRET>"
```

Endpoints: `GET /health` reports `storage: d1` or `storage: memory`, and `POST /telegram`
is the webhook. Every POST must carry `X-Telegram-Bot-Api-Secret-Token`, otherwise 403.
Without the D1 binding the Worker falls back to in-memory state, which works for a session
and loses the conversation on restart.

## WhatsApp webhook

Worker: `booking-operator-webhook`. Callback URL:
`https://booking-operator-webhook.<subdomain>.workers.dev/webhook`

What works today:

- `GET /webhook` answers Meta's verification handshake when `hub.verify_token` matches
  `VERIFY_TOKEN`, and refuses a wrong token with 403.
- `POST /webhook` checks `X-Hub-Signature-256` against `APP_SECRET`, answers Meta with 200
  straight away and does the work afterwards, so a Meta retry cannot become a second
  booking. It fails closed: with no `APP_SECRET` set it refuses every POST with 503 instead
  of processing unverified input, and a missing or wrong signature gets 401.
- Each inbound message is stored once in the `messages` table, keyed by Meta's message id.
- When `ACCESS_TOKEN` and `PHONE_NUMBER_ID` exist it sends one fixed Arabic acknowledgement
  back and marks the row as replied.

What is not built yet:

- No D1 database or binding. Until `MESSAGES` is bound the Worker logs a warning and skips
  the dedupe, so it is handshake only.
- The app secret on the Worker is a placeholder. The real app secret from the Meta app has
  to replace it, or every signed message POST is rejected with 401.
- No qualifying flow on WhatsApp. The four-step conversation exists only in the Telegram
  Worker and has to be ported, along with the slot buttons.
- No approval buttons for the owner on WhatsApp.
- No calendar read or write, no prices, no payments.

Secrets:

| Name | What it is |
| --- | --- |
| `VERIFY_TOKEN` | The string typed into Meta's webhook setup |
| `APP_SECRET` | The Meta app secret, used to verify `X-Hub-Signature-256` |
| `ACCESS_TOKEN` | A WhatsApp system user token, needed to send |
| `PHONE_NUMBER_ID` | The WhatsApp phone number id from the app dashboard |

Deploy:

```
cd worker
npx wrangler deploy
npx wrangler secret put VERIFY_TOKEN
npx wrangler secret put APP_SECRET
npx wrangler secret put ACCESS_TOKEN        # when the app exists
npx wrangler secret put PHONE_NUMBER_ID     # when the app exists
```

When the app exists, create a D1 database, load `worker/schema.sql`, add the
`[[d1_databases]]` block to `worker/wrangler.toml` with binding `MESSAGES`, and deploy again.

## Tests

```
npm test
```

Nineteen tests, no network. Telegram: `/start`, the demo notice, the three answers, slot
choice recorded, repeated update, non-text message, slot computation, secret check, owner
notice caps, retention cleanup, health. WhatsApp: handshake, wrong verify token, bad
signature, unsigned traffic refused when no secret is set, stored once, repeated message not
stored twice, deploy without D1.

## Limits on purpose

- Slots come from a fixed policy, not from a calendar. Nothing is read from Google Calendar
  yet.
- Approving a request does not create a calendar event yet. The owner approves by message
  and the request is marked, that is all.
- No prices, no payments, no discounts. Anything like that stops and goes to the owner.
- The owner is told about a new request at most once per chat, and at most five new leads a
  day. Past either limit the lead is still answered and the request is still saved, but no
  message goes to the owner. That keeps a public bot from flooding his Telegram.
- Everything runs on free tiers: Workers free plan, D1 free plan, Telegram bot API.

Secrets stay out of this repo. `.local-secrets` is gitignored and holds the local copies of
the values above.

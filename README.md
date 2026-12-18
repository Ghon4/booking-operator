# booking-operator

![tests](https://github.com/Ghon4/booking-operator/actions/workflows/tests.yml/badge.svg)
**Try it: [t.me/booking_operator_bot](https://t.me/booking_operator_bot) and send `/start`.**
It replies in Egyptian Arabic, asks what the problem is, which area, and their name, then
offers two slots. Twenty seconds, nothing to install.

<img src="docs/demo.png" width="320" alt="The bot asking for the problem, the area and the name, offering two slots, and the owner card with the typed name">

A booking bot for a small AC maintenance business. A lead writes in, the bot asks what the
problem is, which area they are in, and offers two slots. When the lead picks one, the
request is saved as pending and the owner gets a message with approve and reject buttons.
Nothing is confirmed to the customer until the owner approves, and approving writes the
appointment into a calendar.

## Evidence

**1. The owner card as it arrives**, with approve and reject on it:

<img src="docs/owner-card.png" width="320" alt="The owner card for one request, with the approve and reject buttons under it">

**2. Reject, then the other slot.** The card marked rejected, the customer told the slot is
gone and offered the other one, and the rebooked request confirmed:

<img src="docs/reject-exchange.png" width="320" alt="A rejected card, the alternative slot offered to the customer, and the rebooked confirmation">

**3. The tests, as the run prints them** (`npm test`, trimmed to the summary):

```
$ npm test
1..35
# tests 35
# pass 35
# fail 0
```

**4. The calendar write, read back from the Calendar API** (trimmed to five fields):

```json
{
  "calendar": "be9a7bb193c2326f2c904a3c54c01e9b215e231db03b732283d704767877af8b@group.calendar.google.com",
  "id": "mqnmen0ii58iuf4789he9e20j8",
  "summary": "صيانة تكييف — أشمون",
  "start": "2026-12-09T11:00:00+02:00",
  "end": "2026-12-09T12:00:00+02:00"
}
```

The customer picked the 11:00 slot, and 11:00 Cairo is what the calendar holds.

**5. Still to come:** a screenshot of that event inside Google Calendar, from my phone. The
block above is what the API returned when I asked it, not a description of what should be
there.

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
   is a demo, use fictional details, appointments are written to a demo calendar, and replies
   may be stored. Then it asks what the problem is.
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

What the owner's two buttons do:

- موافق marks the lead `approved`, writes the appointment into the calendar, and edits the
  card in place with the outcome, so the same request cannot be decided twice. If the calendar
  call fails the lead is still approved, the card says the calendar did not take it, and the
  customer is still told the slot is theirs, so nothing silently disappears.
- رفض marks it `rejected`, edits the card the same way, and tells the customer in one line that
  the slot is not available, with the other slot as a button. Picking it opens a fresh request
  with the same details, which reaches the owner again.
- Only `OWNER_CHAT_ID` can press either button. A lead id is guessable, so the sender is
  checked, not just the callback data.

`/cancel` clears the conversation.

### Calendar

Approving signs a JWT with the service account key, trades it for a token, and posts the event
to one dedicated calendar, `Booking Operator`. Its id lives in `GOOGLE_CALENDAR_ID`, and the
service account is shared that one calendar and nothing else in the Google account. The event
carries the name, the area, the problem and the lead id, and its id is stored on the lead as
`calendar_event_id`.

Nothing is read from the calendar: the bot does not check whether a slot is already booked, and
a deleted or moved event does not change the lead.

Storage is D1 database `booking-operator-telegram`, bound as `DB`:

- `updates` holds every Telegram `update_id`, so a retried update is handled once.
- `conversations` holds the current step and the answers so far for each chat.
- `leads` holds the finished requests: the answers, whether the name was typed or came from
  the Telegram profile, the status (`pending_approval`, `approved`, `rejected`), the slot as
  text and as an ISO timestamp, and when the owner was notified, nudged or the customer
  reminded.

Because the conversation lives in the database and not in the Worker, a deploy or a restart
does not lose a lead mid conversation.

An hourly cron does two jobs. It deletes everything older than seven days from all three
tables, so a public demo does not keep a stranger's details around. Then it runs the
follow-ups, which are off unless `FOLLOWUPS` is `on`:

- the owner is nudged once when a request sits four hours unanswered, inside the same daily
  cap as new leads;
- the customer gets one reminder three hours before a confirmed slot.

`POST /followups` with the same secret header runs exactly what the cron runs, so a follow-up
can be triggered and checked without waiting for the top of the hour.

Secrets:

| Name | What it is |
| --- | --- |
| `BOT_TOKEN` | The token BotFather gives for the bot |
| `WEBHOOK_SECRET` | A random string, also passed to `setWebhook`, checked on every POST |
| `OWNER_CHAT_ID` | Optional. The chat id that receives approval requests |
| `FOLLOWUPS` | Plain variable, `off` by default. `on` enables the owner nudge and the customer reminder |
| `GOOGLE_SA_KEY` | The whole service account JSON key, stored as one secret, never in the repo |
| `GOOGLE_CALENDAR_ID` | The id of the `Booking Operator` calendar the event is written to |

Deploy:

```
cd telegram
npx wrangler d1 execute booking-operator-telegram --remote --file=schema.sql
npx wrangler deploy
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put OWNER_CHAT_ID        # optional
npx wrangler secret put GOOGLE_SA_KEY        # the service account JSON, from the file
npx wrangler secret put GOOGLE_CALENDAR_ID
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

Thirty-five tests, no network. Telegram: `/start`, the demo notice, the four answers, the typed
name and the skip, the owner card, approve and reject, the alternative slot after a reject, a
tap from the wrong chat, a lead decided once, the two follow-ups and their cap, slot choice
recorded, repeated update, non-text message, slot computation, secret check, owner notice
caps, an approval freeing the chat for that customer's next request, retention cleanup, health,
the calendar event on approve, the calendar failure path, and the service account JSON signing
a real JWT. WhatsApp: handshake, wrong verify token, bad
signature, unsigned traffic refused when no secret is set, stored once, repeated message not
stored twice, deploy without D1.

## Limits on purpose

- Slots come from a fixed policy, not from the calendar. The bot never reads Google Calendar,
  so it can offer a slot that is already taken.
- Approving writes one event to the `Booking Operator` calendar and nothing else. No other
  calendar is read or written, and nothing else in the Google account is touched.
- The owner hears about a new request at most once per customer chat while that request is
  waiting, and at most five new leads a day. Approving or rejecting frees the chat, so a
  customer he has already decided on reaches him again on their next booking.
- No prices, no payments, no discounts. Anything like that stops and goes to the owner.
- The owner is told about a new request at most once per chat, and at most five new leads a
  day. Past either limit the lead is still answered and the request is still saved, but no
  message goes to the owner. That keeps a public bot from flooding his Telegram.
- Everything runs on free tiers: Workers free plan, D1 free plan, Telegram bot API.

Secrets stay out of this repo. `.local-secrets` is gitignored and holds the local copies of
the values above.

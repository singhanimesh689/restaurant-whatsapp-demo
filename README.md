# Restaurant on WhatsApp — demo (Sanyukti AI)

A phone-first demo of "your whole restaurant on WhatsApp": menu, cart, orders, simulated UPI payment,
live delivery status, table bookings, feedback and an owner/kitchen dashboard.
Built by [Sanyukti AI](https://www.sanyukti.com) to show restaurant owners in person.

**Fictional restaurant ("Swad Sangam Family Restaurant"). No real orders, payments or messages are sent.**

## Pages
- `/` — main demo. Phone: tabs *Customer (WhatsApp)* / *Owner / Kitchen* with unread badges. ≥900px: side by side.
- `/whatsapp-demo` — customer chat only. `/owner` — owner dashboard only.
- Both views share one demo session (id in `localStorage`). To use two phones, open the
  "owner view on another phone" link at the bottom of the dashboard (`/owner?s=<session id>`).

## Run locally
```bash
npm install
npm start          # http://localhost:3000
npm test           # starts the server on a random port and drives the API
```
Works fully without any AI key (guided buttons + keyword understanding in English, Hindi and Hinglish).
Optional: set `GEMINI_API_KEY` (and `GEMINI_MODEL`, default `gemini-3.5-flash-lite`) to let Gemini map
free text the keywords don't understand to an intent / item list. Any error or timeout falls back to keywords.
See `.env.example`; e.g. `node --env-file=.env server.js`.

## How it works
- `config/restaurant.json` — name, hours, menu & prices, riders, localities, time slots, offer code.
- `lib/bot.js` — chat flow, cart & totals, checkout, order state machine (auto timer and owner taps share it),
  bookings + reminder, feedback, reorder, keyword parser, owner summary and "Load sample day".
- `lib/i18n.js` — all bot copy in English and Hindi. `lib/ai.js` — optional Gemini chat for messages no keyword matches (grounded in `config/restaurant.json`, same language/script as the user; any error or 8 s timeout falls back to the keyword reply).
- `lib/store.js` — in-memory sessions, 6 h TTL, capped. Nothing is persisted; a restart clears everything.
- `server.js` — Express JSON API + static files, rate limits, input caps, session id validation, `/health`.
- `public/` — one page (`index.html`, `app.js`, `styles.css`), polls the server every 2 s.

Status timing with "Auto-advance orders" on: accepted ~8 s → preparing ~20 s → out for delivery ~40 s → delivered ~60 s
(pickup: ready / picked up). Owner taps push a status immediately and restart the timer, so nothing is sent twice.
Turn auto-advance off in the dashboard to demo one-tap manual control.

## Reviews and loyalty
- **Google review booster:** after delivery the customer rates 1–5. 4–5 stars → thank-you + "Leave us a Google review"
  button that opens `/demo-review`, a clearly labelled placeholder (it never links to a real business).
  1–3 stars → apology, the next message is captured as the complaint, and the owner view shows a red
  "Unhappy customer" alert at the top with *Mark as called (demo)* and *Resolved*.
- **Loyalty points:** 1 point per ₹10 of each order total (floor), shown on the receipt. "My points" in the main menu
  shows the balance. At checkout, 200 points = free Gulab Jamun (₹0 line) and 500 points = ₹100 off; points are
  deducted when the order is placed. The owner view has a Loyalty list (fictional customers, plus sample-day customers).

## Deploy (Render free)
Push this folder to a Git repo, then in Render: **New → Blueprint** and pick the repo (`render.yaml` is included).
Set `GEMINI_API_KEY` in the dashboard if you want AI free-text understanding. Free instances sleep when idle;
open the site a minute before a meeting.

# Instagram Sales System — v1: Comment → DM → Buy

The system Tarek sells to MENA ecommerce stores. Not a chatbot demo —
a complete funnel, built in code (Node.js + TypeScript + Express),
extended from the demo at `~/workspace/instagram-sales-agent-demo/`
(the webhook gateway, signature check and DM filtering are reused
unchanged; this folder adds comments, order capture and the panel).

**Demo store:** a Saudi abaya store — 3 products, prices in SAR,
delivery Saudi 25 SAR / Gulf 45 SAR, cash on delivery.
Swap `src/products.json` for any store.

> **Safety first:** the system runs in dry-run mode by default
> (`LOG_ONLY=true`). It logs what it *would* send. It sends nothing
> real until you set `LOG_ONLY=false` and add real tokens.
> No real secrets are in this repo — only placeholders in `.env.example`.

---

## The system goal — in one line

**A buyer comments "بكام؟" → the system guides them to DM →
in DM it guides them to buy → the store watches it all on a
control + tracking panel.**

```
Comment "بكام؟ / Le prix svp"
        │  1 public reply ("Sent you the details in DM ❤️")
        │  + 1 private reply with price / sizes / delivery
        ▼
DM: price → size → stock → delivery → order
        │  name → phone → city → size → order logged
        ▼
Panel (/panel): Comments handled · DMs started · Orders + value
        + funnel drop-off + orders to confirm + chats needing a human
```

## What's in v1

| Part | File | What it does |
|---|---|---|
| **Comment handling** | `src/index.ts` — `handleComment()` | Webhook `entry.changes` with `field: 'comments'`. Only the store's own posts. Ignores own comments, empty/spam comments, and comments with no buying intent. Price/size/delivery/availability keywords in Arabic, French and English (`بكام`, `prix`, `price`, `taille`, `size`, `livraison`, `delivery`, `dispo`, `متوفر`…). Complaints get a short public apology + a human flag, never a sales reply. |
| **One private reply, ever** | `src/store.ts` — `recordComment()` | The comment id is recorded *before* sending. A second delivery of the same comment is dropped as `duplicate comment … — already replied once`. Meta allows 1 private reply per comment, within 7 days. |
| **DM → Buy** | `src/index.ts` — `ruleBasedReply()` | Reused from the demo: price/size/stock/delivery from `products.json` (never invented), order flow name → phone → city → size. **New:** when the order completes it is written to `data/store.json` with status `new` (needs confirming). Refunds/complaints/custom go to the human queue, never an auto-promise. |
| **Data log** | `src/store.ts` + `data/store.json` | One JSON file, not a database — on purpose for v1 (see below). Comments, DMs, orders, human queue, activity log. Seeded with 5 demo orders (3,100 SAR) so the panel is demonstrable before the first real customer. |
| **Control + tracking panel** | `src/panel.ts`, served at `GET /panel` | 3 big numbers, funnel with drop-off %, orders needing confirmation, chats needing a human, recent activity. Arabic + English, mobile-friendly, no external assets. Reads ONLY from `data/store.json` — nothing is hard-coded. `GET /api/stats` returns the same numbers as JSON. |
| **Gateway (reused)** | `src/index.ts` — `filterEvent()` | Webhook verification, HMAC SHA-256 signature check, 200-ack-first then async processing, filtering of echoes, delivery/read receipts, reactions, non-text messages and duplicate `mid`s. |

## Why JSON, not a database (yet)

Tarek has no big coding background and the pilot stores have <50
products. A JSON file is inspectable: open `data/store.json` and you
can SEE every comment, DM and order. A store owner can understand it,
and a developer can replace it later. The seam is `src/store.ts` —
swap `load/save` for Postgres calls and nothing else changes.
Move to a database when there are 10+ live clients or two servers.

## How Comment → DM → Buy works end-to-end

1. **Comment arrives.** Meta POSTs `/webhook` with
   `entry[].changes[] = { field: 'comments', value: { id, text,
   media: { id }, from: { id, username } } }`.
   (This is a *different* shape from DM webhooks, which use
   `entry[].messaging[]` — the server handles both in one endpoint.)
2. **Filter.** Own comment? Empty? No buying intent? Already replied?
   → logged and dropped, with the reason.
3. **Reply twice, once each.** Short public reply on the post, then
   ONE private reply in DM with the product details and a call to
   order in DM. Both are logged as `[DRY RUN]` until `LOG_ONLY=false`.
4. **DM flow.** The customer replies in DM. The agent answers from
   the catalog, collects name → phone → city → size, confirms the
   order and writes it to the log with status `new`.
5. **Panel.** The store opens `/panel` and sees: 12 comments handled,
   9 DMs started, 5 orders (3,100 SAR) — funnel 12 → 9 (75%) →
   5 (56% of DMs) — plus which orders still need a phone call to
   confirm and which chats need a human.

## Meta rules this system honours

- **Professional accounts only** (Business / Creator). Personal
  accounts have no API access.
- **Reply-only:** you can only message someone who messaged you
  first. No cold DMs — this code has no way to send one.
- **1 private reply per comment**, within 7 days of the comment
  (during a Live, only while it is on air). Enforced by the
  comment-id dedup in `data/store.json`.
- **24-hour DM window:** free replies for 24h after the customer's
  last message. A human-agent tag extends it to 7 days but needs
  separate Meta approval. Not yet tracked per sender (see TODO).
- **1,000-byte limit** per DM: messages are split on byte length,
  never mid-emoji.
- **200 ack first:** Meta is answered immediately, work happens
  async — otherwise Meta retries and the customer gets duplicates.

## Run it

```bash
cd instagram-sales-system-v1
npm install
cp .env.example .env   # fill VERIFY_TOKEN, APP_SECRET; keep LOG_ONLY=true
npm run dev            # http://localhost:3000
# Panel:  http://localhost:3000/panel
# Stats:  http://localhost:3000/api/stats
# Webhook: GET/POST http://localhost:3000/webhook
```

### 60-second demo (what to show a store)

1. Open `http://localhost:3000/panel` — seeded numbers:
   12 comments, 9 DMs, 5 orders, 3,100 SAR.
2. Run `npm run test:funnel` in another terminal (or show its output):
   a "بكام؟" comment gets a public + private reply, the duplicate is
   ignored, a DM order is taken and logged, the panel total moves
   3,100 → 3,720 SAR.
3. Point at the funnel: "12 commented → 9 came to DM → 5 ordered.
   The gap between comments and DMs is the money you are losing
   today."

## Test it

```bash
npm test            # both suites: webhooks (14 checks) + funnel (35 checks)
npm run test:webhooks   # DM gateway: verification, echo/receipt/duplicate filtering, refund handoff
npm run test:funnel     # full funnel on a FRESH seed store (temp file, deleted after):
                        #   price comment → public + ONE private reply
                        #   same comment again → ignored, private reply still sent once
                        #   non-buying comment → ignored
                        #   DM price question → 620 SAR answer
                        #   DM order (name → phone → city → size M) → order logged, 3100 → 3720 SAR
                        #   refund DM → human queue 1 → 2
                        #   /panel renders the new order + total
```

Tests use a random port per run and a throwaway store file, so
re-running them never hits a stale server or stale data.

## Deploy (same as the demo)

Any host with Node 20+ and public HTTPS. Meta must reach it.

**Railway (easiest):** push to a private GitHub repo → New Project →
Deploy from GitHub → add the `.env.example` variables → use
`https://…up.railway.app/webhook` as the Meta callback URL.

**Render:** New Web Service → Node → Build `npm install && npm run build`,
Start `npm start`, same env vars.

**VPS (~$5/mo):** `git clone` → `npm install && npm run build` →
run under pm2, Caddy/Nginx for HTTPS.

### Connect Tarek's verified Meta app

1. Deploy over public HTTPS (Meta can't reach `localhost`).
2. developers.facebook.com → the verified app → Instagram product →
   webhook callback `https://<domain>/webhook`, verify token =
   `VERIFY_TOKEN`, subscribe to `messages` **and `comments`**
   (feed — this is what delivers comment webhooks; without it,
   step 1 never fires).
3. Instagram app → Settings → Messages → Connected tools →
   **Allow access to messages** ON.
4. Put `IG_ID` + long-lived token in `.env`, swap
   `src/products.json` for the pilot store's catalog, keep
   `LOG_ONLY=true` until a test comment + test DM get the right
   replies, then `LOG_ONLY=false`.

## What is still TODO for production

- [ ] **Database per client:** move `data/store.json` to Postgres
      (one row per client: `ig_id`, encrypted token, catalog,
      prompt, language/tone). Today: one store, one token, one file.
- [ ] **Auth for the panel:** per-client login. Today `/panel` has
      no auth — demo only, never expose it publicly with real
      customer names/phones.
- [ ] **Token refresh:** long-lived Instagram tokens expire (~60
      days). Scheduled refresh + expiry alerts, or a client's
      system silently stops.
- [ ] **24h-window tracking:** store `last_customer_message_at`
      per sender; don't attempt a free reply after 24h.
- [ ] **Queue + retries:** if Meta's send API fails, retry with
      backoff and log it — never retry blindly (duplicates), never
      drop silently.
- [ ] **Comment webhooks in the Meta dashboard:** subscribe to the
      `comments` field explicitly and verify it fires for the
      pilot store's posts (it is a separate subscription from
      `messages`).
- [ ] **Rate limits & abuse guard:** cap replies per sender, ignore
      spam bursts, kill-switch per client.
- [ ] **Advanced Access / app review per client:** each client's
      Instagram account must grant the Meta app the messaging +
      comment permissions. Document the exact click-path for a
      non-technical store owner, or onboarding stalls.
- [ ] **Tests in CI:** run `npm test` on every push.

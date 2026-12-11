# Instagram Sales System — v2

Comment → DM → Buy for Instagram stores, with a client panel.

- A customer comments "بكام؟" → the system replies once in public + once in private DM.
- The customer DMs → the agent answers price / size / stock / delivery, and takes the order (name, phone, city, size).
- Refunds, complaints and custom requests go to a human, never an auto-promise.
- The store owner logs into the panel, sees numbers, a funnel graph, orders, chats needing a human, and can stop the agent or switch on test mode.
- **Safe by default:** `LOG_ONLY=true` — replies are logged, never sent, until the owner flips test mode off.

## How the data works (hybrid — read this first)

**The webhook-fed database is the primary source.** Meta sends every DM and comment to our webhook in under a second and we save it immediately, so panel reads are instant. We save everything because:

- Meta has **no global "list all comments" endpoint** (only per-media comments), so a comments list can only come from saved webhook data.
- Orders, per-chat modes, the human queue and notes are **our data, not Meta's**.
- Live-fetching everything on every panel load would be slow and hit Meta rate limits.

**Live Meta fetch on open fills gaps.** When the client opens a conversation (`GET /api/conversations/:id`), the server also fetches the latest messages live from Meta (`GET /me/conversations` → thread messages, 5s timeout) and merges anything missing into the DB — e.g. messages the store owner sent from the Instagram phone app. Dedupe is by message id, so no duplicates. The fetch is read-only, so it runs even in `LOG_ONLY`. If Meta fails or times out, the server logs a warning and returns the saved thread — it never fails the page.

**No fake data, ever.** If the API is down, the panel shows a big error state, never demo conversations or orders. Demo data exists only in the backend seed (the demo store) and behind the frontend `VITE_DEMO_MODE=true` build flag, clearly badged.

## Token lifecycle (auto-refresh — read this)

Instagram long-lived tokens last **60 days** and, once expired, **cannot be refreshed** — the store would have to log in again. The server renews them by itself, so nobody has to remember:

- **When:** the server refreshes a token once it is older than 7 days, or when it expires within 14 days. A token older than 7 days is renewed, so every token stays at least 53 days from expiry.
- **Rules (Meta):** a token must be at least 24 hours old to refresh. Each refresh restarts the 60 days — the new expiry is read from Meta's response, never guessed.
- **Triggers:** once at server startup, every 24 hours, and on every Connections page load (opportunistic — it only calls Meta when a token is actually due). Render free sleeps, so the 24h timer alone is not reliable; startup + page-load checks are what actually cover it.
- **If a token expires:** the connection is marked not ready, the panel shows "Token expired — reconnect Instagram" in amber with a Reconnect button, and auto-refresh stops trying (Meta can't revive it).
- **Manual:** the Connections page has a "Refresh now" button (`POST /api/connections/:id/refresh-token`). It refuses with `too_soon` if the token is under 24h old.
- **The panel shows it:** under the Instagram card — "Token renews automatically · expires in X days", amber warning under 7 days, expired state + Reconnect button when expired.
- **Never change `TOKEN_ENC_KEY` after a store connects** — stored tokens are encrypted with it and can't be decrypted with a different key (the store would have to reconnect).

## Run locally

```bash
cd instagram-sales-system-v2
npm install
npm run build:all        # backend (tsc) + frontend (Vite) — serves the panel at /
npm test                 # webhook + funnel + v2 API tests (118 checks)
npm run dev              # tsx, http://localhost:3000
# or: npm start          # compiled build
```

Open http://localhost:3000 — the panel (login page) is served at `/`.
Log in with the seed password (see below). The legacy server panel is still at `/panel`.

## Login

One password per store, stored as a bcrypt hash in the SQLite DB.
Seeded from `SEED_PASSWORD` on first boot (default `demo-1234` — local demo only).
**Change it before any real use:** set `SEED_PASSWORD` to a strong password before the first run, or rotate it later via the DB. Sessions are HttpOnly cookies.

## Environment variables

Copy `.env.example` to `.env`. Never commit a real `.env`.

| Var | What it is |
|---|---|
| `VERIFY_TOKEN` | Your own verify token (same value in Meta webhook settings). |
| `APP_SECRET` | Meta App Secret (Settings → Basic). |
| `IG_APP_SECRET` | **Instagram app secret** (Instagram → API setup with Instagram login → Business login settings). Meta signs Instagram-Login webhooks with THIS secret, not `APP_SECRET`. The server accepts either. |
| `IG_APP_ID` | Instagram App ID (same page as `IG_APP_SECRET`). Needed for Connect Instagram (OAuth). |
| `IG_ID` | Instagram Business ID of the store account (the `17841…` number). |
| `PAGE_ACCESS_TOKEN` | Long-lived Instagram user access token with `instagram_business_manage_messages`. Per store. |
| `META_GRAPH_BASE` | `https://graph.instagram.com` (default). |
| `META_API_VERSION` | `v21.0` (default). |
| `LOG_ONLY` | `true` = log replies, don't send. Default `true`. |
| `DB_PATH` | SQLite file, default `data/sales.db`. |
| `REDIS_URL` | Optional. When set, context memory (in-progress orders, dedup, debounce bursts) lives in Redis instead of SQLite — so it survives a server restart. Recommended host: Upstash free tier. When unset, the SQLite fallback is used and everything still works. Never log or share this URL (it contains credentials). |
| `SEED_PASSWORD` | First-boot panel password (default `demo-1234`). |
| `SESSION_SECRET` | Signs session cookies. Set a long random value in production. |
| `TOKEN_ENC_KEY` | Encrypts stored OAuth tokens (AES-256-GCM). If unset, tokens are stored unencrypted and the server warns loudly. Never change it after a store connects. |
| `FRONTEND_URL` | Public URL of this service (used in the OAuth redirect). Defaults to `/`. |
| `PORT` | `3000` (default). |

## What the server does

- `POST /webhook` — Meta webhook: verify signature (`APP_SECRET` or `IG_APP_SECRET`), return 200 fast, process in background, filter echoes/receipts/reactions/own messages/non-text/duplicates, ignore events for other IG accounts (recipient filter).
- `GET /api/health` — uptime check JSON.
- `GET /` — the React panel (login → Home dashboard).
- `GET /panel` — legacy server-rendered panel (public, kept from v1).
- Auth: `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`.
- `GET /api/stats` — comments / DMs / orders / revenue / funnel / human queue.
- `GET /api/conversations`, `GET /api/conversations/:id` (+ live Meta merge), `PATCH /api/conversations/:id/mode`, `POST /api/conversations/:id/messages` (human reply — really sends, refuses outside the 24h window), `GET /api/conversations/:id/contact`.
- `GET /api/connections`, `PATCH /api/connections/:id/capability`, `POST /api/connections/:id/refresh-token` (manual token renewal — see Token lifecycle).
- `GET /api/comments`, `POST /api/connections/:id/comments/:commentId/replies`.
- `GET /api/sources`, `GET /api/orders`, `GET/PUT /api/products`, `GET/PUT /api/store-info`.
- `POST /api/agent/stop`, `POST /api/agent/start`, `GET/PUT /api/agent/test-mode`.
- `GET /auth/meta/instagram/start`, `GET /auth/meta/instagram/callback` — Instagram Login OAuth (code → long-lived token, stored encrypted, webhook subscription, saves `IG_ID`).

## Panel (frontend/)

Vite + React 19 + TypeScript + Tailwind 4, same dark "Noir Glass" design as the dashboard repo. Pages: Home (numbers, funnel graph, orders, human queue, Stop button, test mode), Conversations (Instagram inbox; WhatsApp/Messenger are honest "coming soon"), Comments (Instagram only), Connections (Connect Instagram), Sources (Sheets import + CSV/Excel + Documents), Products (editable table + CSV export/import + Store info box), Settings. French + Arabic + English. Mobile-first: single column on phones, big tap targets, bottom nav.

## Tests

```bash
npm test   # 118 checks: 17 webhook + 34 funnel + 67 v2 API (auth, threads, modes,
           # comments, products, orders, agent stop/start, test mode, OAuth start,
           # hybrid live-merge with a stub Meta server, panel price edit → reply,
           # token auto-refresh + manual refresh with a stub refresh endpoint)
```

`LOG_ONLY=true` in all tests — no real DM is ever sent.

## Deploy

See [DEPLOY.md](DEPLOY.md) for the exact GitHub push + Render steps. **Do not deploy until tested and Tarek confirms.**

## Limits / TODO (honest)

- **SQLite file on disk.** On Render free, the disk resets on redeploy — customer data would be lost. Paying clients need the Postgres/Supabase swap (the storage module in `src/db.ts` is the one place to swap).
- **OAuth callback untested live.** The code paths are implemented, but a real Meta code exchange has not been run yet. Do a real Connect Instagram run before promising clients.
- **`/panel` is still public** (legacy v1). Put it behind login or remove it before real clients.
- **No CSV/Sheets import endpoint yet.** Sources honestly report `needs_setup` until one lands; the panel's CSV import works client-side for products.
- **Stats totals are SAR** (`totalValueSar`) — the demo store is SAR. Multi-currency totals need a follow-up.
- **Delivery/payment in rule-based replies** still come from `src/products.json`; the panel's Store info box feeds the AI prompt. Moving delivery into the DB is a follow-up.
- **Phone check:** the panel was verified by build + responsive-class audit, not a real phone render. Check it on a real phone before the first client demo, especially the 7-item bottom nav.

## LLM (OpenRouter + Gemini)

> Status: the OpenRouter switch is being built — the contract below is fixed.
> See [CHECKLIST.md](CHECKLIST.md) for what is already live and what is still TODO.

**Provider.** OpenRouter, OpenAI-compatible `/chat/completions`. No key is
required: without a key the agent answers with rules only. With a key it also
answers the questions rules can't.

| Var | What it is |
|---|---|
| `LLM_BASE_URL` | `https://openrouter.ai/api/v1` (default). |
| `LLM_API_KEY` | Your OpenRouter key. Also accepts `OPENROUTER_API_KEY`. `OPENAI_API_KEY` still works as a fallback for direct OpenAI. |
| `LLM_MODEL` | `qwen/qwen3.8-omni-flash` (default). |
| `LLM_TRANSCRIBE_MODEL` | `qwen/qwen3.8-omni-flash` (default) — same Omni model, transcribes voice notes. |

Every LLM call uses `temperature: 0.3`, `max_tokens: 300` — short, direct,
friendly answers, same style every time.

**Cost (what the store owner pays).** Same price on OpenRouter as the
provider's list price; OpenRouter adds a 5.5% fee on credit top-ups.

| Model | Input / 1M tokens | Output / 1M tokens |
|---|---|---|
| `qwen/qwen3.8-omni-flash` (default) | $0.15 | $0.47 |
| `google/gemini-3.8-flash` (best quality) | $0.75 | $3.75 |

Gemini 2.5 Flash (the old default) is retired by Google — do not use it. The
direct Gemini replacement, 3.5 Flash, costs $1.50 / $9.00 — 5x more than 2.5
Flash was. Gemini 3.8 Flash is on promotional pricing until Dec 31, 2026 and
its price doubles in January 2027, so it is a quality fallback, not the
budget default.

Estimate: about **$0.00013 per text DM, so $10 ≈ 75,000 DMs**. That is an
estimate — it depends on message length. In practice it costs less, because
rules answer most messages for free (below) and the LLM only gets the rest.

**Rules first — free.** Greetings (salam, السلام عليكم, hi, hello, bonjour…)
and price / size / stock / delivery / order / refund questions are answered by
rules with **zero LLM calls**. The LLM only handles what rules can't answer.

**Photos (vision).** A customer sends a product photo → the agent answers with
vision: which product it is, its price, sizes and delivery.

**Voice (transcription first).** A voice note is transcribed to text first
(with `LLM_TRANSCRIBE_MODEL`), then the text goes through the normal
rules → LLM pipeline. The model never "understands sounds".

**Guardrails.** The LLM answers only about the store and politely refuses
unrelated questions. It never invents a price and never promises a refund —
refunds and complaints go to a human.

**Cost tracking.** `GET /api/stats` returns a top-level `llm` object with
`rules_answered` vs `llm_answered` counters, plus `llm_calls` and input/output
token totals. Every LLM call is also logged on the server with the model name
and token counts, so cost is visible per call, not just in totals.

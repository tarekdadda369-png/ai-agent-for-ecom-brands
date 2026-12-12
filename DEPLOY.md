# Deploy v2 — GitHub + Render

> v2 was pushed to the v1 repo on 2026-12-09 (commit `bd9778e3`, 51 files).
> It REPLACES v1 in that repo. Secrets go only in Render Environment — never in
> git, never in chat.

## 0. Before you start

- `npm install && npm run build:all && npm test` green locally (118 checks).
- Pick a strong panel password — you will set it as `SEED_PASSWORD` in Render.
- Have ready (from Meta, same app as v1): `APP_SECRET`, `IG_APP_SECRET`,
  `IG_APP_ID`, `VERIFY_TOKEN`, `IG_ID`, `PAGE_ACCESS_TOKEN`.

## 1. GitHub — DONE

Code is in `tarekdadda369-png/ai-agent-for-ecom-brands`, branch `main`
(v2 pushed 2026-12-09, replacing v1). No new repo.

## 2. Render — the existing service auto-deploys v2

The existing Render service `ai-agent-for-ecom-brands` watches this repo and
deploys on every push to `main`. The v2 push already triggered a deploy.
Do these two things in the Render dashboard for that service:

1. **Build command — CHANGE IT** (Settings → Build & Deploy → Build Command):
   - Old (v1): `npm install && npm run build`
   - New (v2): `npm install && npm run build:all`
   - Without this, the React panel never builds and `/` shows nothing.
   - Start command stays `npm start`.
2. **Add the new Environment variables** (dashboard → Environment, never in chat):
   - `SEED_PASSWORD` = strong panel password (NOT `demo-1234` — that is the
     default if you leave it empty, and anyone could log in)
   - `SESSION_SECRET` = long random string
   - `TOKEN_ENC_KEY` = 64 hex chars (e.g. `openssl rand -hex 32`) — generate it
     once and never change it afterwards: stored Instagram tokens are encrypted
     with it, and changing it makes them undecryptable (stores would have to
     reconnect)
   - `IG_APP_ID` = Instagram App ID (Instagram → API setup with Instagram
     login → Business login settings)
   - `OPENROUTER_API_KEY` (or `LLM_API_KEY`) = OpenRouter key for the LLM smart replies, photo answers and voice transcription — optional: rules answer without any key, LLM features need the key
   - `LLM_MODEL` = model id, default `qwen/qwen3.8-omni-flash` — optional; change it in Render → Environment any time to switch models (e.g. `google/gemini-3.8-flash` for best quality), no code change needed
   - `REDIS_URL` = optional; when set, context memory (in-progress orders, dedup, debounce bursts) lives in Redis instead of SQLite so it survives a restart. Recommended: Upstash free tier — create a free Redis database there and paste its URL here. When unset, the SQLite fallback is used and everything still works. Never share this URL in chat (it contains credentials).
   - `NODE_VERSION` = `24` — v2 needs Node 24 (`node:sqlite` does not exist
     on Node 20/21). This was NOT set by v1, so add it in Render →
     Environment; do not assume it is already there. The repo also pins it
     now (`engines` in `package.json` + `.node-version`), so a fresh deploy
     cannot silently fall back to Node 20 again.
   - Everything else (`VERIFY_TOKEN`, `APP_SECRET`, `IG_APP_SECRET`, `IG_ID`,
     `PAGE_ACCESS_TOKEN`, `LOG_ONLY=true`, `PORT=3000`,
     `META_GRAPH_BASE`, `META_API_VERSION`) is already set from v1 — check it
     is still there.
3. Wait until it says **Live**. The URL stays the same:
   `https://ai-agent-for-ecom-brands.onrender.com`
   (Render free sleeps after inactivity — first load can take ~1 minute.)

## 3. Meta — one new redirect URI

The webhook is already set up for v1 on the same URL, so no change needed:

- Callback URL: `https://ai-agent-for-ecom-brands.onrender.com/webhook`
- Verify token: the same `VERIFY_TOKEN` you set in Render.
- Subscribed to `messages` and `comments`.

For Connect Instagram (OAuth) add the redirect URI in the same Instagram API
setup page (Business login settings → valid OAuth redirect URIs):

- `https://ai-agent-for-ecom-brands.onrender.com/auth/meta/instagram/callback`

## 4. Verify live (in order)

```bash
curl https://ai-agent-for-ecom-brands.onrender.com/api/health
# {"ok":true,"service":"instagram-sales-system-v2","log_only":true,...}
```

1. Open `https://ai-agent-for-ecom-brands.onrender.com/` → the panel login page (not JSON).
2. Log in with `SEED_PASSWORD`. With `SEED_DEMO=false` Home starts empty and shows the **Get set up** checklist (connect Instagram, products, country/delivery/payment, go live). With demo seed on, it shows 12 comments → 9 DMs → 5 orders, 3,100 SAR.
3. `GET /api/stats` without login → `401` (auth works).
4. From a personal account, DM `test_n8n`: `بكام العباية الكلاسيك؟` → Render Logs show `[inbox]` + `[DRY RUN] Would send...`, and the panel DM count moves 9 → 10.
5. Friend DMs Tarek's personal account → Logs show `[filter] Ignored: DM for different IG account`, count stays 10 (recipient filter).
6. In the panel, change a product price → send another test DM asking the price → the reply quotes the NEW price (this proves panel ↔ agent wiring).
7. Test Connect Instagram in the panel (OAuth) — first real run; check the connection shows ready.

Only when all of the above pass, flip test mode off in the panel for a real live reply test on `test_n8n` — the panel switch is the control now; `LOG_ONLY` in Render only sets the safe default on first boot.

## 5. After go-live

- Watch Render Logs for the first 24h; refunds/complaints go to the human queue.
- Data persistence: see section 6 — without it, every Render restart wipes orders and the Instagram connection.
- Rotate `SEED_PASSWORD` after the first login; store it in a password manager, never in chat.

## 6. Keep data across restarts — free (Litestream)

Render free has no persistent disk: the instance restarts every few hours and
on every deploy, and `data/sales.db` is lost. `npm start` runs
`scripts/start.sh`, which uses **Litestream** to stream every SQLite change to
S3-compatible storage and restore it on boot. Cost: $0 within free tiers.

1. Create a free bucket — **Cloudflare R2** (10 GB free) or **Backblaze B2**
   (10 GB free). Make it private.
2. Create an access key limited to that bucket.
3. Render → service → Environment, add (never in git or chat):
   - `LITESTREAM_REPLICA_URL` = `s3://<bucket>/sales.db?endpoint=<s3-endpoint>`
     - R2: endpoint `https://<account-id>.r2.cloudflarestorage.com`
     - B2: endpoint `https://s3.<region>.backblazeb2.com`
   - `LITESTREAM_ACCESS_KEY_ID`, `LITESTREAM_SECRET_ACCESS_KEY`
   - `SEED_DEMO` = `false` (a real store starts empty, no fake demo rows)
4. Build command must be `npm install && npm run build:all` (it downloads the
   Litestream binary into `bin/`). Start command: `npm start`.
5. Deploy. Logs show `[start] Litestream replicating ...`. Restart the service
   from the dashboard → the products / store info you saved are still there.

Without `LITESTREAM_REPLICA_URL` the app still runs (plain node) and logs a
warning that data will not survive a restart.

### Free-tier tips

- Render free sleeps after 15 min without traffic, and a sleeping server
  misses nothing (Meta retries webhooks), but the first reply is slow. A free
  uptime pinger (e.g. cron-job.org) on `/api/health` every 10 min keeps it
  awake.
- Render gives 750 free instance-hours per month **per workspace**. Two
  always-on free services (e.g. this one + n8n) need ~1,460 h, so suspend the
  service you do not use.
- Upgrade path when the first client pays: Render Starter ($7/mo, no sleep)
  + a persistent disk, or keep Litestream (it also works as a backup).

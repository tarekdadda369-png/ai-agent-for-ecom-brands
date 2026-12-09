# Deploy v2 — GitHub + Render (do NOT run until Tarek confirms)

> v2 is built and tested locally only. Nothing below has been executed.
> Do the steps in order. Secrets go only in Render Environment — never in
> git, never in chat.

## 0. Before you start

- `npm install && npm run build:all && npm test` green locally (105 checks).
- Pick a strong panel password — you will set it as `SEED_PASSWORD` in Render.
- Have ready (from Meta, same app as v1): `APP_SECRET`, `IG_APP_SECRET`,
  `IG_APP_ID`, `VERIFY_TOKEN`, `IG_ID`, `PAGE_ACCESS_TOKEN`.

## 1. Push to GitHub

Create a new repo (or reuse the v1 repo on a new branch — a new repo is cleaner):

**Option A — new repo (recommended):**
```bash
cd ~/workspace/instagram-sales-system-v2
# 1. Create the repo on github.com (New repository), e.g. instagram-sales-system-v2
# 2. Then:
git init
git add -A
git commit -m "v2: SQLite + auth + OAuth + React panel (Comment → DM → Buy)"
git branch -M main
git remote add origin https://github.com/tarekdadda369-png/instagram-sales-system-v2.git
git push -u origin main
```

**Option B — with the Muse GitHub snapshot push** (same tool used for v1):
push the files below to `tarekdadda369-png/instagram-sales-system-v2`, branch `main`.
Include: `.env.example`, `.gitignore`, `README.md`, `DEPLOY.md`, `render.yaml`,
`package.json`, `package-lock.json`, `tsconfig.json`, `src/*`, `scripts/*`,
`data/store.json`, `frontend/*` (except `frontend/node_modules`, `frontend/dist`).
Never push: `.env`, `node_modules/`, `dist/`, `frontend/dist/`, `data/*.db*`.

Verify on GitHub: repo shows the files above, `README.md` renders, and
`frontend/src/App.tsx` exists.

## 2. Create the Render service

1. Render dashboard → **New → Web Service** → **Build and deploy from a Git repository** → pick the v2 repo.
2. Render reads `render.yaml` automatically:
   - Name: `instagram-sales-system-v2`
   - Environment: Node, plan Free
   - Build: `npm install && npm run build:all` (backend + React dashboard)
   - Start: `npm start`
3. Set Environment variables in Render (dashboard → Environment, never in chat):
   - `NODE_VERSION` = `24`
   - `LOG_ONLY` = `true`
   - `PORT` = `3000`
   - `META_GRAPH_BASE` = `https://graph.instagram.com`
   - `META_API_VERSION` = `v21.0`
   - `VERIFY_TOKEN` = your own token (same as in Meta webhook settings)
   - `APP_SECRET` = Meta App Secret (Settings → Basic)
   - `IG_APP_SECRET` = Instagram app secret (Instagram → API setup with Instagram login → Business login settings)
   - `IG_APP_ID` = Instagram App ID (same page)
   - `IG_ID` = store's Instagram Business ID (`17841…`)
   - `PAGE_ACCESS_TOKEN` = long-lived Instagram token
   - `SEED_PASSWORD` = strong panel password (NOT `demo-1234`)
   - `SESSION_SECRET` = long random string
   - `TOKEN_ENC_KEY` = 64 hex chars (e.g. `openssl rand -hex 32`) — generate it once and never change it afterwards: stored Instagram tokens are encrypted with it, and changing it makes them undecryptable (stores would have to reconnect)
4. Click **Create Web Service**, wait until it says **Live**.
   Your URL will be `https://instagram-sales-system-v2.onrender.com`
   (Render free sleeps after inactivity — first load can take ~1 minute).

## 3. Point Meta at the new service

In developers.facebook.com → your app → **Instagram → API setup with Instagram login → Configure webhooks** (and/or Webhooks product):

- Callback URL: `https://instagram-sales-system-v2.onrender.com/webhook`
- Verify token: the same `VERIFY_TOKEN` you set in Render.
- Subscribe to `messages` and `comments`.
- Wait for **Verified**.

For Connect Instagram (OAuth) add the redirect URI in the same Instagram API setup page (Business login settings → valid OAuth redirect URIs):

- `https://instagram-sales-system-v2.onrender.com/auth/meta/instagram/callback`

## 4. Verify live (in order)

```bash
curl https://instagram-sales-system-v2.onrender.com/api/health
# {"ok":true,"service":"instagram-sales-system-v2","log_only":true,...}
```

1. Open `https://instagram-sales-system-v2.onrender.com/` → the panel login page (not JSON).
2. Log in with `SEED_PASSWORD`. Home shows the seeded demo numbers: 12 comments → 9 DMs → 5 orders, 3,100 SAR.
3. `GET /api/stats` without login → `401` (auth works).
4. From a personal account, DM `test_n8n`: `بكام العباية الكلاسيك؟` → Render Logs show `[inbox]` + `[DRY RUN] Would send...`, and the panel DM count moves 9 → 10.
5. Friend DMs Tarek's personal account → Logs show `[filter] Ignored: DM for different IG account`, count stays 10 (recipient filter).
6. In the panel, change a product price → send another test DM asking the price → the reply quotes the NEW price (this proves panel ↔ agent wiring).
7. Test Connect Instagram in the panel (OAuth) — first real run; check the connection shows ready.

Only when all of the above pass, flip test mode off in the panel (or set `LOG_ONLY=false` in Render) for a real live reply test on `test_n8n`.

## 5. After go-live

- Watch Render Logs for the first 24h; refunds/complaints go to the human queue.
- **SQLite warning:** on Render free, `data/sales.db` resets on redeploy. Before the first paying client, move to Postgres/Supabase (swap `src/db.ts`) and re-seed.
- Rotate `SEED_PASSWORD` after the first login; store it in a password manager, never in chat.

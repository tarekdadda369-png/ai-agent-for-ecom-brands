# How the agent works — the map

Read this first. It shows what happens to one Instagram message, where each
part lives, and **which file to open when you want to change something**.

## 1. One customer message, start to finish

```mermaid
flowchart TD
    IG[Customer writes on Instagram] -->|Meta sends a webhook| GW[http + pipeline/webhook-inbox.ts<br/>check signature, save event, answer Meta 200]
    GW --> KIND{Comment or DM?}
    KIND -->|comment| CM[pipeline/comments.ts<br/>public reply + one private DM]
    KIND -->|DM| DM[pipeline/dm.ts<br/>save message, voice→text, photo]
    DM --> STOP{Agent stopped?<br/>Chat paused / human?}
    STOP -->|yes| SAVE[Message saved, no reply<br/>you answer from the dashboard]
    STOP -->|no| LANG[agent/lang.ts<br/>which language? ar / fr / en]
    LANG --> RULES[agent/rules.ts<br/>cancel · change · status · discount · refund<br/>order steps · price · greeting]
    RULES -->|rule found| WAIT[Debounce 1.5 s<br/>several messages → ONE reply]
    RULES -->|no rule| LLM[agent/llm.ts<br/>AI answer, store facts only]
    LLM -->|"[HANDOFF]" or bad price| HUMAN[core/human.ts<br/>'À traiter par vous' list]
    LLM --> WAIT
    WAIT --> SEND[channels/instagram.ts<br/>send, 3 retries]
    SEND -->|failed / 24h window closed| HUMAN
    RULES -->|refund, complaint, discount| HUMAN
```

The text of every reply comes from **`agent/messages.ts`**. The products,
prices, delivery and payment come from the **database**, which you edit in
the dashboard or load from a **store pack** (`stores/*.json`).

## 2. Folders

| Folder / file | What it does | You open it when… |
|---|---|---|
| `src/agent/messages.ts` | **Every sentence the agent says**, in Arabic, French and English | you want to change a reply's wording |
| `src/agent/rules.ts` | The decisions: keyword lists at the top, then cancel / change / order steps | the agent misunderstands a word, or you want a new rule |
| `src/agent/lang.ts` | Detects the customer's language (Arabic script, Darija in Latin letters, French, English) | a dialect word is detected as the wrong language |
| `src/agent/llm.ts` | The AI fallback: its instructions (`buildSystemPrompt`) and the price check | the AI answers badly |
| `src/pipeline/dm.ts` | DM flow: save, debounce, rules → AI, hand-off, shared posts, reminders | timing or flow problems |
| `src/pipeline/comments.ts` | Comment replies (public + private) | comment behaviour |
| `src/pipeline/webhook-inbox.ts` | Receives Meta's webhooks durably (never loses one) | rarely |
| `src/channels/instagram.ts` | The only code that sends to Meta (dry-run gated, retried) | rarely |
| `src/core/catalog.ts` | Product matching + the product card | product names are not recognised |
| `src/core/countries.ts` | Per country: phone rules, currency, example cities | adding a country |
| `src/core/store-profile.ts` | Store facts (name, country, delivery, payment) from the DB | rarely |
| `src/core/store-pack.ts` | Loads `stores/<name>.json` at boot (`STORE_PACK`) | rarely |
| `src/db.ts` | The only file that talks to SQLite | rarely |
| `src/http/api.ts` | The dashboard's API | adding a dashboard feature |
| `src/config.ts` | Every setting read from environment variables | see section 4 |
| `stores/` | One JSON file per store / per demo | making a demo for a lead |
| `frontend/` | The React dashboard | dashboard design |
| `scripts/test-*.mjs` | Tests (`npm test`). `test-real-chat.mjs` replays a real chat | after any change |

## 3. Where to change what

| I want to… | Do this |
|---|---|
| Change how a reply is worded | `src/agent/messages.ts`: edit the `ar` / `fr` / `en` text |
| Make the agent understand a new word (e.g. Darija "chhal") | `src/agent/rules.ts`: add it to `PRICE_WORDS`, `ORDER_WORDS`, … at the top |
| Make a dialect word count as Arabic | `src/agent/lang.ts`: add it to `ARABIZI` |
| Change products, prices, delivery, payment | Dashboard → Products (then **Download setup** to keep it in `stores/`) |
| Make a demo store for a lead | Copy `stores/demo-dz.json`, then set `STORE_PACK` on Render (see `stores/README.md`) |
| Change what the AI may say | `src/agent/llm.ts` → `buildSystemPrompt` |
| Stop the agent / take over a chat | Dashboard: Stop button, or Pause / Human on the conversation |
| Test without sending real DMs | Dashboard: test mode ON (replies are only logged) |

## 4. Settings (Render → Environment)

| Variable | Default | What it does |
|---|---|---|
| `STORE_PACK` | — | Store file loaded at boot (`stores/<name>.json`) |
| `REPLY_DEBOUNCE_MS` | 1500 | Wait before replying, to group quick messages into one reply |
| `ABANDONED_IDLE_MS` | 30 min | When an unfinished order gets one reminder |
| `VELOCITY_WINDOW_MS` | 10 min | Repeat orders inside it go to review (fake-order guard) |
| `DUPLICATE_WINDOW_MS` | 60 min | Same product again inside it → "did you order twice?" |
| `LLM_API_KEY` / `LLM_MODEL` | — / gpt-4o-mini or qwen | The AI fallback (no key = rules only) |
| `LOG_ONLY` | true | First-boot dry-run; the dashboard's test-mode switch controls it after |
| `SEED_DEMO` | true | Fill an empty database with fake demo data (production: false) |
| `IG_ID`, `APP_SECRET`, `IG_APP_SECRET`, `VERIFY_TOKEN`, `PAGE_ACCESS_TOKEN` | — | Meta connection (secrets: only in Render, never in code) |

## 5. Design patterns used (and why)

- **Inbox (durable webhook queue)**: Meta gets "200 OK" at once and the event is saved first, so a crash never loses a message.
- **Rules first, AI second (chain of responsibility)**: rules answer the common questions for free and never invent a price. The AI only sees what the rules can't answer.
- **State machine (order draft)**: name → phone → city → size → done, one step per message, saved after each step.
- **Templates separate from logic**: `messages.ts` holds what is said; `rules.ts` decides which message.
- **Debounce**: one reply per burst of messages.
- **Fail-safe to a human**: when unsure (AI fails, bad price, refund, send error), the chat goes to your "À traiter par vous" list instead of guessing.
- **Repository**: only `db.ts` runs SQL.

## 6. Known limits (honest list)

- On the free Render plan the database is wiped when the server sleeps. Orders and chats disappear; the store setup comes back from `STORE_PACK`. Before a real client: paid instance + disk, or Litestream.
- Store texts (delivery, payment) are shown as you wrote them. Write them in the language(s) your customers read.
- Darija detection uses a word list (`lang.ts`). Unknown words fall back to the customer's last language.

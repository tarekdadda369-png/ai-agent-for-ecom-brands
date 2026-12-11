# LLM Upgrade — Checklist

Fixed contract for the OpenRouter / Gemini upgrade, plus the debounce,
webhook-inbox, fake-order, cancel, isolation, Redis and buying-case
additions. One line per item, so nothing depends on anyone remembering it.

**Status (verified 2026-12-09 by the build coordinator against the code in
this repo + a full `npm test` run): 368 checks, 0 failures** (17 webhook +
34 funnel + 67 v2 API + 137 LLM + 15 webhook-inbox + 98 buying).
Line numbers are `src/index.ts` unless stated otherwise.

How to use this file: when an item lands, verify it in the code (not from
memory), flip it to DONE and add the file + line as evidence. A TODO is
fine; a false DONE is not. Do not push / deploy until the test suites are
green.

## 1. OpenRouter switch

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 1.1 | `LLM_BASE_URL` (default `https://openrouter.ai/api/v1`) | DONE | `src/index.ts` line ~75: defaults to OpenRouter, or `https://api.openai.com/v1` only when the legacy `OPENAI_API_KEY` is the only key set. |
| 1.2 | `LLM_API_KEY`, also accepts `OPENROUTER_API_KEY`; `OPENAI_API_KEY` still works as fallback for direct OpenAI | DONE | Lines ~69–77: `LLM_API_KEY` wins, then `OPENROUTER_API_KEY`, then `OPENAI_API_KEY`; keys are never logged. |
| 1.3 | `LLM_MODEL`, default `qwen/qwen3.8-omni-flash` | DONE | Line ~77; `LLM_TRANSCRIBE_MODEL` default `qwen/qwen3.8-omni-flash` (line ~79). |
| 1.4 | Temperature `0.3` on every LLM call | DONE | `callLlm` (~line 1218): `temperature: 0.3` in the request body. |
| 1.5 | `max_tokens: 300` on every LLM call | DONE | Same `callLlm` body: `max_tokens: 300`. |
| 1.6 | `.env.example` updated (LLM vars, OpenRouter key, model defaults) | DONE | `.env.example` lines 25–34: `LLM_BASE_URL`, `LLM_API_KEY`, `OPENROUTER_API_KEY`, `LLM_MODEL`, `LLM_TRANSCRIBE_MODEL`, legacy `OPENAI_*` fallback note. |

## 2. Guardrails + context

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 2.1 | Store-only answers | DONE | `buildSystemPrompt` (~line 1182): "STRICT SCOPE — answer ONLY about this store…". |
| 2.2 | Polite refusal of unrelated questions | DONE | Same prompt: "politely refuse and steer back to the products". Tested (unrelated question → refusal, test-llm). |
| 2.3 | Never invent a price | DONE | Prompt: "NEVER invent a price, size or stock level"; plus `validateLlmReply` enforces it in code (gap G17, see below). |
| 2.4 | Never promise a refund | DONE | Prompt: "NEVER promise a refund or a return"; refund/complaint DMs go to the human queue (`REFUND_WORDS`). |
| 2.5 | Last 6 messages as context | DONE | `conversationHistory` (~line 1197): `getMessages(...).slice(-6)`, inbound as user / outbound as assistant; current inbound de-duplicated. |
| 2.6 | Per-call logging with model + token counts | DONE | `callLlm`: `[llm] model=… in=… out=…` from the response `usage` object; 429 logged distinctly. |
| 2.7 | Rules-answered logging | DONE | `[rules] answered … (zero LLM cost)` in `handleComment` and `flushBurst`; counters in `GET /api/stats` (see 3.3). |

## 3. Rules-first

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 3.1 | Greetings (AR/FR/EN) — zero LLM calls | DONE | `GREETINGS` (~line 1108): hi/hello/hey/salam/سلام/السلام عليكم/مرحبا/أهلا/اهلا/هلا/صباح الخير/bonjour/salut/bonsoir/good morning/good evening. Rules are evaluated at receipt (`handleDm`), LLM only if rules have no answer. Tested (greeting → 0 stub calls). |
| 3.2 | Price comments — zero LLM calls | DONE | Comment replies never call the LLM: `privateCommentReply` is rules-only and `handleComment` never calls `aiReply`. |
| 3.3 | `rules_answered` vs `llm_answered` counters in `GET /api/stats` | DONE | `getLlmStats`/`bumpLlmStats` (~line 1160, persisted in settings as `llm_stats`); `/api/stats` returns top-level `llm: { rules_answered, llm_answered, llm_calls, llm_input_tokens, llm_output_tokens }` (line ~2338). |

## 4. Photos (vision)

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 4.1 | Image attachments accepted | DONE | `filterEvent`: image attachment with URL (not a sticker) passes. |
| 4.2 | Downloaded with store token | DONE | `downloadAttachment` (~line 1300): Bearer token first, plain fetch fallback, 15s timeout, never logs the URL. |
| 4.3 | Vision call (which product, price, sizes, delivery) | DONE | `aiVisionReply`: `image_url` content part + "which product in our catalog is this? Give its price, sizes and delivery, short and friendly." |
| 4.4 | Stored as `"[photo] ..."` | DONE | Inbound stored as `[photo] <text>`; after a successful vision call the text is updated to `[photo] <description>` (`updateMessageText`); the identified product is remembered so "I want to order it" orders the right one. |
| 4.5 | LOG_ONLY safe | DONE | Vision runs, Meta sends are dry-run logged only (`isDryRun()` gate in `sendToMeta`). |

## 5. Voice (transcription-first)

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 5.1 | Audio attachments accepted | DONE | `filterEvent`: audio attachment with URL passes. |
| 5.2 | Transcribed to text first (model + endpoint documented) | DONE | `transcribeAudio` (~line 1328): same `/chat/completions` endpoint with an `input_audio` part, model `LLM_TRANSCRIBE_MODEL` (default `qwen/qwen3.8-omni-flash` — one Omni model for text, image and audio). Documented in the code comment + README. |
| 5.3 | Transcript goes through the normal rules → LLM pipeline | DONE | Transcript becomes `effectiveText` and flows through rules-first + debounce exactly like a typed message. |
| 5.4 | Stored in DB | DONE | Stored as `[voice] <transcript>`; on transcription failure stored as `[voice]` and the customer is asked once to type instead (no retry loop). |

## 6. Anti-spam / rate limiting / bounce

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 6.1 | Per-sender cooldown (several messages within ~2.5s get ONE combined reply) | DONE | See §8 (debouncing). |
| 6.2 | Send retry max 3 with backoff | DONE | `sendToMeta`: 3 attempts, ~500ms then ~1000ms, each attempt logged. |
| 6.3 | Never retry 24h-window errors | DONE | `sendToMeta`: 400 / 24h-wording errors return `false` immediately, no retry. |
| 6.4 | Webhook retry protection verified: 200 immediately + mid dedup in memory + DB + comment id saved before sending | DONE | 200 is sent only after the event is saved to the inbox (see §9); `seenMids` + `messageExistsByMid` + `addMessage` dedupes on `external_id`; `handleComment` calls `recordComment` before sending. |
| 6.5 | Every dropped event logged with reason | DONE | All filter rejections carry a `reason` and are logged (`[filter] Ignored: …`, `[comment] Ignored: …`). |
| 6.6 | AI replies respect the 24h window | DONE | `within24h` (via `getLastInbound`) gates `sendAutoReply` and `flushBurst`; expiry calls `flagOutside24h` → human queue. Human reply endpoint also enforces 24h (403 `outside_24h_window`). |

## 7. Tests + docs

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 7.1 | Stubbed OpenRouter tests: temp / max_tokens / model assertions; vision; voice; 5 rapid DMs → 1 reply; duplicate mid → 1 store + 1 reply; greeting / price comment zero LLM calls; unrelated question refused | DONE | `scripts/test-llm.mjs` (137 checks, stub OpenRouter server) + `scripts/test-webhook-inbox.mjs` (15) + `scripts/test-buying.mjs` (98); all green in `npm test`. |
| 7.2 | README LLM section | DONE | `README.md` "LLM (OpenRouter + Gemini)": provider, env vars, cost table, $10 ≈ 20,000 DMs estimate (labeled as estimate), rules-first, vision, voice, guardrails, cost tracking. |
| 7.3 | DEPLOY.md env vars (`OPENROUTER_API_KEY` / `LLM_API_KEY`, `LLM_MODEL`) | DONE | `DEPLOY.md` §2, with optional note + model-change note. |
| 7.4 | This CHECKLIST.md | DONE | This file. |

## 8. Debouncing ("bouncing" = DEBOUNCING)

Tarek's rule: one sender's rapid messages get ONE reply to the whole
context — "hi", "How are you", "I'm curious" is one burst, not three
replies. A lone "??" after a question is answered from the burst +
history, not alone.

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 8.1 | Messages saved to DB immediately on arrival; only the reply is delayed | DONE | `handleDm` stores via `addMessage` before any reply logic; `queueReply` only delays the reply. |
| 8.2 | Per-sender timer ~2.5s, reset on each new message from the same sender | DONE | Two-stage: `DETECT_MS` 500 / `BURST_MS` 2500 sliding (`armBurstTimer`/`queueReply`); timer resets on every new message; unref'd so it never keeps the process alive. |
| 8.3 | Reply computed from the burst + last 6 messages, not the last message alone | DONE | `flushBurst` joins burst texts and calls the LLM with `conversationHistory` (last 6). |
| 8.4 | Order state machine advances line by line mid-order, ONE reply at the end | DONE | Rules evaluated at receipt in `handleDm`; a burst that rules fully answered sends its LATEST rule reply only. Tested (name+phone burst → one reply asking for the city). |
| 8.5 | Rules first still applies on the combined burst | DONE | Greeting / price burst → rules answer, zero LLM calls (tested). |
| 8.6 | Restart edge case | DONE | Burst state is persisted in the context store (`src/context-store.ts`, Redis or SQLite); the timer itself is in-process, but the startup recovery flushes stale persisted bursts (`recoverPendingBursts`) instead of dropping them silently. Messages are always already stored. |

## 9. Webhook inbox (ack-then-crash hole, found by Tarek)

The hole: 200 was returned BEFORE processing, and nothing was saved —
a crash between the 200 and the processing lost the message forever
(Meta does not retry after a 200).

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 9.1 | `webhook_events` table: id, raw JSON body, status (received/processing/done/failed), attempts, created_at | DONE | `src/db.ts` `CREATE TABLE IF NOT EXISTS webhook_events` + index on (status, created_at); helpers `insertWebhookEvent` / `listPendingWebhookEvents` / `markWebhookEvent`. |
| 9.2 | New order: verify signature → save raw event (received) → THEN return 200 → process from the saved record | DONE | `app.post('/webhook')` (~line 2980): insert first, 200 second, `processWebhookEventRecord` third. One SQLite insert is milliseconds; Meta's timeout is far longer. |
| 9.3 | Startup recovery: re-process events left in received/processing | DONE | `recoverPendingWebhookEvents` runs at boot; dedup (`seenMids` + `messageExistsByMid`) makes re-processing safe — never double-store or double-reply. |
| 9.4 | Processing failures retry with backoff, max 3 attempts, then mark failed + flag human | DONE | `processWebhookEventRecord`: retry delays, `WEBHOOK_MAX_ATTEMPTS` = 3, then `failWebhookEvent` marks failed and flags every sender for a human. Unparseable JSON fails immediately (no retries), still logged + marked. |
| 9.5 | Fully-down case already safe (Meta retries on its own when it gets no 200) | DONE | No code needed — noted here so it is not re-litigated. |
| 9.6 | Tests: crash between 200 and processing → handled exactly once; failed send → retry then human flag | DONE | `scripts/test-webhook-inbox.mjs` (15 checks, green). |

## 10. Fake order catching

COD fake orders: wrong numbers, prank names, order-and-refuse.

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 10.1 | Phone format validation per country | DONE | `validatePhone` (~line 345): Saudi 9 digits starting 5 after +966; Morocco 9 digits starting 6/7 after +212; Egypt 10–11 digits starting 1 after +20; with/without country code and spaces; national formats (05/06/07/01) accepted; all-same digits, <9 digits, unrecognised bare numbers rejected (customer is re-asked). |
| 10.2 | Nonsense-name check | DONE | `isFakeName` (~line 380): "test", "aaa", single letters, emoji-only, no letters → re-ask; 3 strikes → human flag. |
| 10.3 | Velocity check + refused-delivery history | DONE | At order completion: same sender/phone again within 10 min, refused-delivery history, or gift (phone differs from sender history) → status `needs_review` + human-queue item with the reason logged. |
| 10.4 | Flagged orders: status `needs_review`, human queue, never auto-confirmed or shipped | DONE | `needs_review` in `ORDER_STATUSES`; `orderView` exposes it; panel orders API shows it. |

## 11. Cancel order

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 11.1 | Cancel words at any stage: mid-order drops the draft + confirms | DONE | `CANCEL_WORDS` (~line 473): cancel / annuler / إلغاء / الغي / الغاء / "cancel my order" / etc., checked BEFORE the order state machine. |
| 11.2 | Saved `new` / `needs_review` order → `cancelled` + confirm | DONE | Cancel looks up the sender's own latest open order and sets status `cancelled`. |
| 11.3 | Confirmed/shipped/delivered → NOT cancelled silently; "already on the way" + return / human offer + human flag | DONE | `alreadyOnTheWayReply` (~line 499) + human flag. |
| 11.4 | Always confirmed back to the customer in their language | DONE | Cancel replies are bilingual (Arabic + English) throughout. |

## 12. Isolation (hard rule)

One customer must NEVER control another customer's order.

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 12.1 | Cancel/change apply ONLY to the sender's own latest open order | DONE | Cancel/change look up by sender id only (`new`/`needs_review`); `looksLikeOtherOrder` + `isolationReply` refuse "cancel order 5" / "cancel Ahmed's order" politely + human flag. |
| 12.2 | Never expose order numbers or IDs to customers in replies | DONE | No order id/number appears in any DM reply (asserted by tests). |
| 12.3 | Panel sees all orders; customers see only their own | DONE | Panel APIs are store-wide (behind login); DM replies only ever reference the sender's own order. |
| 12.4 | Test: sender A cannot cancel sender B's order | DONE | `scripts/test-buying.mjs`: B's order stays `new`, A is refused politely. |

## 13. Context memory in Redis

| # | Item | Status | Note / evidence |
|---|---|---|---|
| 13.1 | Context store abstraction: order drafts, dedup mids, cooldowns, pending bursts | DONE | `src/context-store.ts` (296 lines): `ContextStore` with `OrderDraft`, `PersistedBurst`, dedup-mid mirror, cooldown markers, last-product memory. In-memory Map/Set remain only as a fast cache. |
| 13.2 | Redis backend when `REDIS_URL` is set (Upstash free tier recommended) | DONE in code, NOT tested live | `ioredis` 6.1.1 installed (`package.json`); Redis backend implemented; **no Redis server exists in this environment, so the Redis path is typechecked but never exercised**. Recommend a quick Upstash check before a paying client. URL is never logged. |
| 13.3 | SQLite fallback when `REDIS_URL` is unset (local dev + Render free keep working) | DONE | SQLite `context_kv` table (`src/db.ts`); all 368 test checks run against it. |
| 13.4 | Debounce timers stay in-process; burst state survives in the store; startup flushes stale bursts | DONE | `recoverPendingBursts` (500ms timer at startup); `maybeRecoverLostReply` closes the last ack-then-crash gap (duplicate mid with no reply and no queued burst re-evaluates rules once, otherwise flags a human). |
| 13.5 | `REDIS_URL` in `.env.example`, README, DEPLOY.md | DONE | `.env.example` (Upstash note); README LLM section; `DEPLOY.md` §2. |

## 14. Buying-from-chat case list

One product per order row is the data model (deliberately not changed);
a multi-item order is two order rows.

| # | Case | Status | Note / evidence |
|---|---|---|---|
| 14.1 | Start → name → phone → city → size → confirm | DONE | Order state machine (`ruleBasedReply`); tested end-to-end (test-buying). |
| 14.2 | Price/size/delivery questions, then order | DONE | Rules answer questions; `ORDER_WORDS` starts the flow; product remembered from a photo question. |
| 14.3 | Order more than one product (multi-item / second order) | DONE | Second order = second order row with a different `productId`; tested. |
| 14.4 | Change product mid-order | DONE | Change commands re-checked before the state machine consumes text as a field. |
| 14.5 | Change size / city / phone / name / payment mid-order and on a saved order | DONE | Change handlers in `ruleBasedReply`; tested (change size M → L). |
| 14.6 | Cancel | DONE | See §11. |
| 14.7 | Invalid phone / fake name | DONE | See §10. |
| 14.8 | Customer goes silent mid-order (abandoned) | DONE | Sweep (`ABANDONED_SWEEP_MS` default 15 min / `ABANDONED_IDLE_MS` default 30 min): marks abandoned, ONE gentle reminder max, then closes; skipped in human/paused mode and outside the 24h window. Test env can shorten the thresholds. |
| 14.9 | Order placed but confirmation call unanswered (stay unconfirmed, do not ship) | DONE | Orders stay `new`/`needs_review` until the store confirms in the panel (`PATCH /api/orders/:id/status`); nothing auto-ships. |
| 14.10 | Customer refuses delivery (mark refused, flag human, no reship without confirmation) | DONE | `REFUSED_WORDS` → status `refused` + human flag; no reship path exists. |
| 14.11 | Change delivery address after ordering | DONE | Address change handled as an order-field change on the sender's own open order. |
| 14.12 | "Where is my order?" (new → confirmed → shipped → delivered / cancelled / refused) | DONE | Status answered from the DB (`orderStatusReply`); store updates status in the panel via `PATCH /api/orders/:id/status` (400 invalid / 404 unknown / 401 unauthenticated). |
| 14.13 | Change payment method | DONE | Payment change handled as an order-field change (`payment` column on orders, `orderView` exposes it). |
| 14.14 | Order via photo (vision) and via voice note (transcription) | DONE | See §4/§5; vision remembers the identified product so "I want to order it" orders the right one. |
| 14.15 | Order for someone else / gift (different name/phone allowed, flag if the phone differs from sender history) | DONE | Gift flag → `needs_review` + human queue (see 10.3). |
| 14.16 | Duplicate order (same sender + product in a short time → "did you order twice?") | DONE | Same sender + product within 60 min → ask to confirm/cancel the second; never ships two. Tested. |
| 14.17 | Discount / price negotiation (no discount without store approval → human) | DONE (as human-flag) | `DISCOUNT_WORDS` → human queue; the agent never offers a discount itself. |
| 14.18 | Returns / exchanges after buying (human) | DONE (as human-flag) | `RETURN_WORDS` → human queue. |
| 14.19 | Size out of stock mid-order (offer another size/product or waitlist, never confirm what is not in stock) | DONE | Stock checked at the size step; out-of-stock size is refused with alternatives/waitlist (Embroidered L is stock 0 in the seed data — the tests use M). |

## 15. Gap review (failure modes)

Added 2026-12-09 by the gap reviewer; statuses below were re-verified
2026-12-09 by the build coordinator after the backend worker landed and
the coordinator applied the small must-have patches (G4, G5, G9.4/G9.5,
G11, G12/G13, G15, G17, G18, G2, G3). Line numbers are `src/index.ts`
unless stated otherwise. Fail-safe rule throughout: when the system does
not know, the chat goes to the human queue — a silently dropped message
is a TODO, not a DONE.

**Counts: 27 rows — 21 DONE / 5 PARTIAL / 1 TODO.** The single TODO (G20)
is "must-have before first client" and has no small patch (Postgres swap).

| # | Item | Status | Evidence / what is missing |
|---|---|---|---|
| G1 | Debouncing | DONE | See §8. |
| G2 | Duplicate delivery | DONE | DM: `seenMids` + `messageExistsByMid` + `addMessage` dedupes on `external_id UNIQUE`; mid is marked seen ONLY after the message is stored (`handleDm`), so an inbox retry cannot look like a duplicate of an unsaved message. Comment: `filterComment` dedupes against the JSON log and `recordComment` saves the id BEFORE sending, so a re-delivered comment hits "duplicate comment — already replied once". |
| G3 | Webhook retries | DONE | 200 acked only after the inbox insert (§9); record-level retry with backoff (max 3) + `failWebhookEvent` human flag. NOTE: a per-entry try/catch in `processWebhookPayload` was tried and REVERTED — it swallowed entry errors, so a throwing entry was marked `done` instead of retried + human-flagged, and the inbox suite caught it (checks 11–12). The record-level retry is the guarantee: on retry, already-processed entries dedup (`messageExistsByMid` / comment id), so the batch still completes. |
| G4 | Rate limits (Meta + LLM) | DONE | Meta 429: `sendToMeta` honours `Retry-After` (default 5s, cap 60s) with ONE extra wait not counted as an attempt, then the normal 3-attempt retry. LLM 429: `callLlm` logs `[llm] 429 rate-limited` distinctly and never retries (falls back to rules once). |
| G5 | Spam floods | DONE | Per-sender LLM cap: max 10 LLM calls per sender per rolling hour (`llmCallsBySender`); past that, the chat goes to a human with a short handoff and no further LLM calls. In-memory only — a restart resets the count (fails open). No global webhook rate limit yet (nice-to-have later). |
| G6 | 24h window expiry | DONE | `within24h` gates `sendAutoReply` and `flushBurst`; expiry → `flagOutside24h` → human queue. Human reply endpoint also enforces 24h (403). `sendToMeta` never retries 24h errors. Caveats (not blocking): `flagOutside24h` stores the agent's reply text, not the customer's message; comment private replies have a separate Meta 7-day window that is never checked. |
| G7 | Token expiry | PARTIAL | DB-token path DONE: auto-refresh (`src/token-refresh.ts`), manual refresh endpoint, `daysLeft` in `connectionView`. Gap: the env-fallback token (`PAGE_ACCESS_TOKEN`) has NO expiry on file and `refreshTokensIfNeeded` returns early with no DB token — if the env token expires, sends just fail with no warning and no human flag. |
| G8 | Message ordering | PARTIAL | Storage order is sound (`getMessages` orders by `created_at, id`; webhook entries processed sequentially). Gap: a new burst can start while an earlier `flushBurst` is still awaiting its LLM call (the burst is deleted from `pendingBursts` when its timer fires), so a later reply can overtake an earlier one; out-of-order Meta redelivery is stored in arrival order, not re-sorted by timestamp. |
| G9 | Non-text content (overall) | DONE | Photo + voice DONE (§4/§5); sticker recognised + logged (no reply, acceptable); location + video stored + flagged + acknowledged (G9.4/G9.5). |
| G9.1 | Photo | DONE | See §4. |
| G9.2 | Voice | DONE | See §5. |
| G9.3 | Sticker | PARTIAL | Explicitly recognised and logged ("sticker — no reply needed"), so it is not a mystery drop — but it is not stored in the DB and never reaches the human queue. Acceptable for a lone sticker; a sticker sent as an answer mid-order (e.g. instead of a size) is lost. Nice-to-have later. |
| G9.4 | Location | DONE | Was silently dropped; now `filterEvent` rejects it as `unsupported attachment (location)` and `handleDm` calls `flagUnsupportedAttachment`: stored as `[location]`, flagged for a human, and a short acknowledgement reply is queued ("a human will look at this shortly"). |
| G9.5 | Video | DONE | Same path as G9.4: stored as `[video]`, flagged for a human, acknowledgement queued. Tested (test-llm checks 85–91: stored, human queue +1, no invented reply). |
| G10 | Very long messages | PARTIAL | Outbound DONE: `splitMessage` splits on 1,000 BYTES without splitting mid-emoji. Inbound gap: no length cap on an incoming DM — a multi-thousand-character message is stored whole and sent whole to the LLM (cost + context bloat); `conversationHistory` passes the last 6 messages untruncated. |
| G11 | Empty messages | DONE | Empty comment filtered (`filterComment`: `trim().length < 2`); text-less message with no supported attachment is ignored with a logged reason; whitespace-only DM now also rejected (`filterEvent` checks `text.trim()`). |
| G12 | Customer changing mind mid-order | DONE | Cancel/change words are checked BEFORE the order state machine consumes text as a field (`CANCEL_WORDS`, change handlers); a change mid-order updates the draft instead of corrupting it. See §11/§14.4–14.5. |
| G13 | Two orders at once | DONE | Second-order guard: a new order while one is in progress asks to finish/cancel first; a completed second order is a separate order row (multi-item, §14.3); duplicate second order asks "did you order twice?" (§14.16). Full multi-order queueing is not built — the fail-safe (detect + human) covers the rest. |
| G14 | Store changing price mid-conversation | PARTIAL | Price reads are live: `replyProducts()` reads the DB on every reply, `buildSystemPrompt` rebuilds from live products per LLM call, and orders are priced at completion — so a panel price edit DOES change the next reply. Gaps: no notice to the customer that the price changed since the order started, and `conversationHistory` can carry the OLD price in past assistant messages, which the model may repeat. |
| G15 | Meta API downtime | DONE | DM: `sendToMeta` retries 3x, then `sendAutoReply` returns `send-failed` and `flushBurst` calls `flagSendFailed` → human queue. Comment: `handleComment` now sends FIRST and only marks `ai_replied` after both sends succeed; on failure it upserts status `failed` + human flag. `sendPublicCommentReply`/`sendPrivateCommentReply` remain single-fetch (no retry) — a failed comment reply is flagged, not retried. |
| G16 | LLM downtime / timeout | DONE | `callLlm` has `AbortSignal.timeout(30000)` and returns `null` on any failure; `flushBurst` then flags a human and sends only the short handoff message (never the generic fallback). Vision falls back to the text pipeline. |
| G17 | LLM returning garbage / invented price | DONE | `validateLlmReply`: a number that looks like a price (3–4 digits, or 2 digits with a currency word) must be a real catalog price or delivery cost; a failing reply is discarded, flagged for a human, and the handoff is sent instead. Applies to text and vision replies (both flow through `flushBurst`). Note: the check is deliberately narrow (3–4 digits) so "24h" and similar do not false-positive. |
| G18 | Panel login abuse | DONE | Login brute-force guard: 5 failed logins from one IP block it for 15 minutes (429 `too_many_attempts`); successful login clears the count. Legacy `GET /panel` is now behind login (`requireAuth`, 401 when logged out) — test-funnel and test-v2-api were updated to log in first. Remaining note: session cookie has no `Secure` flag (`setSessionCookie`); seed password still defaults to `demo-1234` — change it in production (documented in DEPLOY.md). |
| G19 | Webhook signature failures | PARTIAL | Verification itself DONE: HMAC-SHA256 over the raw body, tries both `APP_SECRET` and `IG_APP_SECRET`, `timingSafeEqual`, bad signature → 403 + warn log. Gap: FAILS OPEN — when no secret is set it returns `true` ("demo only"), so a production server with missing env vars accepts forged webhooks. |
| G20 | Database reset on redeploy | TODO — must-have before first client | Risk: a Render redeploy / free-disk reset wipes every conversation, order and human-queue row with no backup. SQLite file `data/sales.db` (`src/db.ts` `dbPath()`); `render.yaml` itself notes "Render free disks are ephemeral; move to Postgres/Supabase for paying clients". Same risk covers the JSON log `data/store.json` (same disk). BIG — no small patch: needs the Postgres/Supabase swap (`src/db.ts` is the single SQL seam). Fine for the demo/first pilot only. |
| G21 | Panel showed the seed login name test_n8n as the connected account | DONE | Found live 2026-12-11: `connectionView` read `stores.username` (seeded as 'test_n8n') instead of `ig_username`, which the OAuth callback saves. The card showed @test_n8n no matter which account connected, and the Connect/Reconnect label (keyed off the same field) could never flip. Fixed: identity now comes from `ig_username` (test-v2-api check 13b pins it). |
| G22 | Demo seed masqueraded as real data after a real account connected | DONE | Found live 2026-12-11: after OAuth, the panel still showed the demo store name, demo numbers (12→9→5) and demo products with demo prices. Fixed: on OAuth success the callback runs `clearDemoSeed()` (removes seed rows only — `c-seed-*`, `cust-seed-*`, `ord-seed-*`, `hq-seed-*`, the 6 demo products, demo store info; real rows never matched) and renames the store to the connected @username when it is still the demo name. Tested by `scripts/test-demo-clear.mjs` (seed cleared exactly, real order survived, second clear is a no-op). |

## How to use this file

- When an item lands, verify it in the code (not from memory), flip it to
  DONE and add the file + line as evidence.
- When the backend worker reports an item done, re-check it here before
  pushing or deploying.
- Do not push / deploy until the test suites are green — they are
  (368 checks, 0 failures, verified 2026-12-09).
- The remaining known risks before a paying client: G20 (Postgres swap),
  G7 env-token expiry (no warning), G19 fail-open signatures (set the
  secrets), Redis backend untested live (Upstash check), OAuth callback
  untested live with real Meta.

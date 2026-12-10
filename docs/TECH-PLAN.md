# email-flow — Tech Plan

Companion to REQUIREMENTS.md and DESIGN.md.

## Principles

1. Runs locally or hosted, with the move being config only: change the database URL, add a cron, update the OAuth redirect. No rewrite.
2. One language, one process type. TypeScript everywhere. No Redis, no queue service, no separate worker service. Background work is rows in a table processed by a function.
3. Own database is the source of truth for triage state. Gmail is transport plus a rough mirror.
4. Vendors behind one module. Nothing outside `lib/ai` knows which model or gateway answered.
5. Tests only where silent failure misfiles mail: classification and sync.

## Stack

| Layer | Choice | Why |
|---|---|---|
| Framework | Next.js App Router, TypeScript | Runs as one process locally, deploys to Vercel unchanged, AI SDK native |
| Package manager | pnpm | Fast, strict |
| Database | Postgres 16 with pgvector, Docker locally, Neon hosted | Same engine both places, built-in full-text search now, vectors in 1.5 |
| ORM | Drizzle | SQL-shaped, migrations are plain SQL that run identically on Neon |
| Gmail | Google APIs Node client, OAuth 2 per account | Official, supports history sync and label writes |
| Classification | Claude Haiku 4.5 (`claude-haiku-4-5-20251001`) via `@ai-sdk/anthropic`, structured output | Fast, cheap, same key as the rest; probabilities are self-reported, so thresholds sit higher |
| Second opinion | TypeSafe Jev (`jev-1.13.0`, pinned) over plain HTTP in `lib/ai/jev.ts` | Calibrated probabilities, about 250ms and $0.00004 a call; confirms Claude's doubtful buckets, never generates text |
| LLM | Claude via `@ai-sdk/anthropic` with existing key | Summaries, questions, later drafts |
| Embeddings | OpenAI `text-embedding-3-small` through Vercel AI Gateway, 512 dimensions, $0.02 per million tokens | Optional key; stored mail is embedded for later semantic search |
| UI | Tailwind 4, shadcn base, custom tokens from DESIGN.md | Fast to build, restyled hard so it isn't generic |
| Palette | cmdk | Keyboard-first command palette, extensible with actions |
| Editor | Tiptap | ProseMirror, emits clean HTML, h1-h3 bold italic underline links images |
| Email HTML | sanitize-html server-side, sandboxed iframe render | Strip scripts and trackers, block remote images by default |
| Sync process | Separate Node script, `pnpm sync`, loops every 5 min locally; Vercel cron hits the sync route when hosted | Same pass both ways, decoupled from web server |
| Tests | Vitest, unit only on `lib/classify` and `lib/sync` | Lighter to start |

## Repo layout

```
email-flow/
  app/                    Next.js routes and UI
    (mail)/               three-pane shell, buckets, thread, compose
    api/sync/route.ts     GET or POST runs one sync pass, used by the cron
    api/auth/google/      OAuth start and callback per account
  lib/
    db/                   drizzle schema, client, migrations
    gmail/                client factory, fetch, history, label writes, send
    sync/                 orchestration: poll, store, enqueue classify, write back
    classify/             classifier prompt, thresholds, correction context, rules
    ai/                   provider wiring, summarize, embed, ask.ts (plan and answer questions)
    mail/                 html sanitize, text extraction, thread grouping
    actions/              archive, snooze, work, move, undo log
  scripts/
    sync.ts               local loop runner
    backfill.ts           year-to-date import per account
    ask.ts                pnpm ask: a question from the terminal
  docker-compose.yml      postgres with pgvector
  DESIGN.md
  docs/
```

## Data model

Core tables, Drizzle in `lib/db/schema.ts`.

The rail includes Triage, Inbox, Work (unless the owner turned the Work list off in settings, stored as `settings.work`), Snoozed and Digest for action, followed by News, Paper Trail and Receipts, with Sent, Drafts and Trash below. Digest lists live, unstarred, unsnoozed threads in four sections (`digestSection` in `lib/sync/stale.ts`): needs reply past the reply threshold, deadlines overdue or due within a day, Triage past its threshold, and Work past its threshold. A thread sits in one section, a deadline first. Its badge and list use the same account filter and cutoffs; deadlines sort soonest first, the rest by when they became stale, oldest first. Today's briefing, once made, sits above the sections; an older day's is never shown.

- `accounts`: id, email, label, color, oauth tokens (encrypted at rest with a key from env), gmail history cursor, last sync at, signature html.
- `threads`: id, account id, gmail thread id, subject, last message at, bucket (inbox, news, paper_trail, receipts, triage, out), bucket source (ai, user, rule), bucket confidence, seen at, snoozed until, needs reply, deadline at, work at (stored as `pinned_at`: when the thread entered Work, null when not in Work), starred at (null when not starred; a starred thread is pinned on top of its list), archived, participants summary, list summary and the last message time it covers, the last message time entity extraction covered. Group id links twins: copies of one conversation in different accounts (they share a Message-ID) act as one thread, see Twins.
- `messages`: id, thread id, gmail message id, from, to, cc, date, snippet, html sanitized, text, is inbound, gmail labels, headers subset (list-unsubscribe, precedence, in-reply-to).
- `attachments`: id, message id, filename, mime, size, gmail attachment id. Metadata only.
- `senders`: id, email, domain, display name, first seen, screener decision (allowed, out_spam, out_not_now, none), decided at, decided by (ai, user), images allowed, notes. Shared across accounts, with a per-account seen count in a join table.
- `classifications`: id, thread id, model, raw response json, bucket probabilities, urgency, human written, legit new sender, created at. Append-only.
- `corrections`: id, thread id, sender id, from bucket, to bucket, created at. Append-only, feeds classify context.
- `rules`: id, text, structured json parsed by Claude on save, enabled, created at.
- `jobs`: id, type (classify, writeback, backfill, entities, embed, digest), account id (null for the daily digest, which spans accounts), payload json, status, attempts, run after, error. The queue.
- `digests`: id, day (unique local date), content json (last 24 hours' arrivals per bucket, needs reply, deadlines, Triage and stale counts), summary (Claude's 2 to 5 lines), model, created at. One row per day, written by the `digest:<day>` job a sync pass enqueues once the set hour has passed.
- `embeddings`: id, message id, thread id, account id, 0-based chunk, embedded text, attachment metadata on chunk 0, model, 512-dimensional vector, created at. One row per message chunk; quoted replies are excluded.
- `actions_log`: id, thread id, action, payload, undone at. Powers undo.
- `keybindings`: command id, keys (text array, empty unbinds), updated at. Only overrides of the defaults in code.
- `projects`: id, name, slug (the view's address, `/p/<slug>`), label name (the Gmail label it mirrors to, adopted when an account has it), since (mail older than this is never sorted in by the app; null for all history; threads the owner labelled join whatever their age), created and updated at. `project_labels`: project id, account id, the label's Gmail id there. `threads.project_suggested_id` is a project sorting asks about, and `project_checked_at` when sorting last read the thread (null: read it next pass). `project_dismissals`: project id and thread id the owner said no to, never sorted or asked again. `threads.project_id` and `project_source` (ai, user, rule) place a thread in a project, which takes it out of every bucket view the way Work does; its bucket stays underneath for when it leaves. Moving to a bucket takes it out of its project.
- `settings`: key (text primary key), value (jsonb), updated at. The `stale` value stores Work, reply and Triage day thresholds; `digest` stores the hour (0 to 23) and time zone the daily digest is made at.
- `compose_uploads`: id, part, filename, mime type, data (bytea), created at. Files attached in compose, uploaded in 4 MB parts (Vercel caps a request body at 4.5 MB) and joined on send, then deleted. Leftovers expire after a day.

- `entities`: id, type (person, project, company), name, normalized name, aliases, summary, user edited at, merged into id, deleted at. Merged-away and deleted entities stay as tombstones. `entity_links`: entity id and exactly one of thread, message, sender or other entity id, relation (entity to entity only), source (ai, user), rejected. `entity_questions`: an ordered pair of entities, the model's "same as?" question, the thread it came up in, status (open, same, different, dismissed), answered at; one per pair, ever. See Semantic layer.

Later work uses the stored vectors for semantic search.

## Sync pipeline

`lib/sync/run.ts` does one pass for one account:

1. Call Gmail history list from the stored cursor. With no cursor (first sync) or a stale one, store a fresh cursor at once and record a catch-up listing in `accounts.catch_up` (the last 14 days, or since last sync at). Each pass works through up to 250 of its threads in saved batches, so a quota error or restart loses at most one batch.
2. For each new or changed message: fetch full, sanitize, upsert message and thread. Mirror read state and archive state from Gmail labels into our columns. A reply (inbound mail newer than the thread's last message) brings an archived thread back on every copy, in any bucket or project, and ends a snooze early.
3. For each thread that is new and inbound: enqueue a classify job. New messages also enqueue an embed job when the gateway key is set. Old mail woken up in Gmail is the exception: a thread we never stored, reported because a label or star changed on it, whose newest message is older than the 14-day window. It is stored archived and read, keeps a Gmail star as it is, gets no classify, and is written back out of Gmail's inbox. The backfills import old mail on purpose and skip this.
4. Enqueue unembedded history at low priority, then process pending jobs for the account: live jobs first, including classify, embed and writeback.
5. Store the new cursor.

Every Gmail call goes through a per-account limiter in `lib/gmail/quota.ts`: at most 4 calls in flight, a token bucket spending 100 quota units a second (Gmail allows 15,000 a minute per user, shared by the loop, backfill and web), and 429 or rate-limit 403 retries with jittered exponential backoff that honor Retry-After. A pass that still runs out of quota ends quietly and resumes next pass; it is not a sync failure.

`scripts/sync.ts` loops all accounts every 5 minutes. `app/api/sync/route.ts` runs one pass, protected by a bearer secret, which the Vercel cron calls when hosted. The refresh button calls the same route.

After the accounts, each pass makes the daily digest (`lib/sync/digest.ts`) under its own advisory lock: once the local time in the `digest` setting's zone reaches its hour, it enqueues a `digest:<day>` job with no account, unless `digests` has that day, then runs the jobs that have no account. The job gathers the last 24 hours across accounts, with replies, deadlines and Triage counted by the digest view's sections so the lines talk about the threads listed under them, asks Claude for 2 to 5 lines (`lib/ai/digest.ts`) and inserts the day's row; a failed call retries with the job's backoff. Both runners reach it, and the dedupe key and the unique day keep it to one per day.

Initial backfill: `scripts/backfill.ts` walks messages from January 1 of the current year forward, per account, in batches, enqueuing classify for each thread but with a lower priority so live mail is never behind history. It paces Gmail through the same limiter on a smaller budget (`--rate`, default 60 units a second, about a quarter of the per-user quota) and waits out rate limits instead of failing.

Full history: `pnpm backfill --full` imports everything before January 1, walking backwards from there to the oldest thread. It keeps its own `backfill` row per account (dedupe key `backfill-full:<accountId>`), whose payload holds the page token and offset as the cursor and the seen and imported counts settings shows, so it never resumes or restarts the year-to-date row. Each step is `runFullImport`, budgeted in threads and saved after every batch, small enough for a function run later. It stores messages, threads and attachment metadata through the same ingest as sync. Classification policy for old mail: threads still in Gmail's inbox are classified at backfill priority, with writeback; archived ones keep the bucket from Gmail's categories, stay archived, get no AI call and no writeback, so Gmail labels on untouched old threads stay as they are. A copy joining a group the user already placed takes that state as usual. `pnpm backfill --full --measure` prints per-account counts, sizes and token estimates for classifying and embedding the old mail, and writes nothing.

## Classification pipeline

`lib/classify/classify.ts`, one Claude Haiku 4.5 call per thread, structured output validated against a zod schema:

- Prompt: a fixed system prompt (bucket, urgency and screening definitions) marked for prompt caching, then a user message with sender facts (domain, prior decision, counts across accounts), subject, first 2k chars of text, headers like list-unsubscribe and precedence, the enabled rules, and up to 5 similar recent corrections (same sender or domain first, then same subject words) as examples.
- Output in one call: probabilities for inbox, news, paper_trail and receipts (normalized to sum to 1, top one is the bucket), urgency 1-5, human written probability, if sender is unknown legit new sender probability, and a one-line summary for the list, in the mail's own language. The raw output and model id go to `classifications`, the summary to the thread. A new message in a known thread queues the same call in summary-only mode, which never moves the bucket; the list shows the snippet until the summary catches up, and News always keeps the snippet. `pnpm summarize` fills summaries for threads imported before them, paced in calls per minute. Errors and 429s throw with SDK retries off, so the job runner's backoff retries.
- Thresholds in `lib/classify/thresholds.ts`, per bucket. Above threshold: apply and set bucket source ai. Thresholds sit a notch above what a calibrated classifier would need, since the model reports its own confidence. Below: apply the top bucket but mark as suggested and show the `--info` inline note. Unknown sender below the legit threshold: bucket triage.
- Second opinion (`lib/classify/confirm.ts`): an AI placement below threshold (not promoted, not held in triage) is asked once more of Jev, with one Choice over the four buckets on sender, subject, list-unsubscribe and the first 1,500 characters. When Jev picks the same bucket with confidence 0.9 or more, the placement is applied without the suggested note. The bucket itself never changes. Jev's answer is kept in the classification's raw response; a Jev error or a missing `JEV_API_KEY` leaves the suggestion as it was. Failed CI runs go to inbox and paid bookings (flights, hotels, car rentals, itineraries) to receipts, in both Claude's and Jev's definitions. `pnpm confirm [--limit n] [--dry-run]` applies it to threads classified before it existed.
- Urgency 4 or higher on a paper_trail or receipts result promotes to inbox. This is the failed-payment rule.
- Participation (`lib/classify/participation.ts`): ingest runs it on every thread with an outbound message, classify again after a triage call. Undecided inbound senders become allowed by ai, a triage thread whose first sender is now allowed moves to inbox (source ai), all logged in `actions_log` as `participation` under one batch, the move enqueuing writeback. Senders whose AI let-in was undone (an open `undoAiAllow` row) are skipped. `pnpm participation [--dry-run]` applied it once to mail synced before the rule.

User moves write a correction row and set bucket source user. Rules are entered as text in settings, Claude parses them into structured hints stored alongside, and both text and structure go into the classifier prompt.

## Semantic layer

`lib/sync/entities.ts` reads people, projects and companies out of placed Inbox and Receipts mail: one Claude Haiku call per conversation (`lib/ai/entities.ts`), run as an `entities` job, on the messages since the last read (`entities_message_at`), with known entities as candidates (those linked to the participants, or named in the mail). Twin copies are read once and linked on every copy. A proposal resolves to a known id, then a person's known sender address (so one person across accounts and addresses is one entity), then a matching name or alias of the same type, else a new entity; the user's own addresses are never an entity. When the model is unsure a new entity is a known one, it opens a yes/no "same as?" question instead of guessing. Each sync pass queues up to 20 threads from the last 30 days, and only with `ANTHROPIC_API_KEY` set; older mail goes through `pnpm entities [--since] [--limit] [--rate] [--account] [--dry-run]`, run on purpose after a `--dry-run` estimate. Corrections stick: a user edit freezes name, aliases and summary; a merged or deleted entity stays as a tombstone so its names resolve to the winner or to nothing; a removed link stays as a rejected row; a pair is never asked twice.

## Project sorting

`lib/classify/projects.ts`, once per sync pass and account after ingest, on up to 200 threads outside every project that sorting has not read (`project_checked_at` null). No model call. The evidence is only the owner's own placements (`project_source` user, Gmail labels and searches included) and threads left outside every project, so the app never learns from itself; twins count once:

- sender: of this sender's other threads, how many sit in each project. Sure at 3 or more and 80%; asked at 1 and 50%.
- domain: the same for the sender's organisation (personal mail providers excluded). Sure at 5 and 85%; asked at 3 and 50%.
- meaning: with embeddings, the threads of the 40 nearest chunks within 0.45 cosine distance. Asked at 3 and 60%, never sure. Only searched for live threads with nothing sure.

A sure call moves the thread and its twins in (`project_source` ai) and queues writeback; an unsure one on a live thread sets `project_suggested_id`, archived history is never asked about. A project's `since` and the owner's dismissals rule it out. Making a project, from a label or a search, marks every thread since its `since` unread for sorting (`resortProjects`). Taking a thread out of a project, or answering no, writes a dismissal.

## Write back to Gmail

`lib/sync/writeback.ts`, run as jobs so failures retry:

- Ensure labels `superfer/inbox`, `superfer/news`, `superfer/paper-trail`, `superfer/receipts`, `superfer/triage` exist per account.
- On bucket change: set the matching label, remove the others. For news, paper_trail, receipts, and triage: also remove INBOX so Gmail's inbox mirrors our Inbox bucket.
- Read, archive, trash, spam: mirror both ways. Gmail changes come in via history, ours go out via modify.
- Star: `STARRED` on every message while starred, removed on unstar. A star pins a thread in the list that holds it and moves nothing, so Gmail's inbox label follows the bucket as for any thread. Sync reads a star as a change, not a state: STARRED appearing on or leaving a thread since the labels we last stored stars or unstars the whole group (`starChange`, `starGroup`). Our own writeback, or a twin copy Gmail never starred, then matches what we stored and is never read back as the user's.
- Projects: a project thread carries its project's label in place of a bucket label, out of INBOX, and loses every other project label; a thread outside projects loses them all. The label is found by name on each account (`lib/sync/projects.ts`), made there the first time a thread of the project is written, and its id kept in `project_labels`. It is read back: on ingest, a thread carrying a known project label joins that project as the owner's placement, and one whose project's known label is gone leaves it, unless a writeback is pending. A new project starts with every thread its label already carries, whatever its `since`. In a project, INBOX is never read as archive state.
- Snooze, work, screener decisions, deadlines: never written to Gmail.

## Twins

The same mail sent to two of the user's accounts is two Gmail threads. `lib/sync/twins.ts` links them on ingest into one group (`threads.group_id`, smallest key wins when groups merge), and `pnpm twins [--dry-run]` linked mail synced before. A group is one thread everywhere: lists and counts show one copy (live, then starred, unsnoozed, in Work, unseen, newest; chosen among the accounts toggled on) with every account's square, the reading pane merges all copies' messages by Message-ID, and every thread action applies to all copies under one batch, writing back per copy on its own account. Replies leave from the copy in the account the latest inbound message was addressed to. A new copy joining a group takes the state the user gave it instead of being classified again; when copies disagree, the copy with the most recent user action in `actions_log` wins, logged as `reconcile`.

## Actions and undo

Every user action goes through `lib/actions`. It writes the local change, logs to `actions_log`, enqueues writeback, and returns an undo token. The UI shows the toast and calls undo with the token. Single-thread actions never confirm. Bulk actions from the palette call a preview function first that returns the affected thread list.

## Command palette

cmdk with three sources: navigation (buckets, accounts, settings), thread search, and actions. Phase 1 search is Postgres full-text over subject, sender, recipients, and text with a tsvector column and a GIN index, accent-insensitive through `unaccent`, with simple filters parsed from the query: `from:`, `account:`, `before:`, `after:`, `bucket:`. Several `from:` values, repeated or comma-separated, match any of them. The palette first requests keyword results for immediate display, then requests a hybrid list when the query has words and embeddings are enabled. Hybrid search combines up to 200 full-text candidates with filtered vector candidates using reciprocal rank fusion (k = 60), keeping keyword relevance tiers ahead of semantic-only results. Semantic-only threads are tagged `related`; bulk previews and actions still use keyword matches only. Actions on results show the preview count in `--info` and execute after Enter. An `ask: <text>` row is always present for a query, moves to the top when the text looks like a question, and runs only on Enter.

Questions (`POST /api/ask`, `lib/ai/ask.ts`, `lib/search/ask.ts`) take two calls. Claude Haiku plans: intent (`answer`, or `list` for "show me all"), the few keywords, dates read against the user's today and timezone, senders, accounts, buckets, named people, projects and companies, and whether a file is asked about. The plan is written as a palette query, shown to the user, and run through the same search, so its filters mean what they mean typed. Retrieval fuses hybrid search with the threads linked to the named entities (reciprocal rank fusion, k = 60), threads with a real attachment first when a file is asked about. Claude Sonnet then answers from the top 12 threads (the 3 latest messages each, quotes cut, 40,000 characters in all), citing them as `[n]`; attachments are filenames only, so the answer points to the email with the file and never describes it. For `list`, the bulk set is the keyword matches plus entity-linked threads, never vector-only neighbours, which show as `related`. The route streams newline-delimited JSON events: `plan` (intent and query), `sources`, `list` (hits, ids, total), `text` deltas, then `done` or `error`; aborting the request stops the Claude call. `pnpm ask "<question>" [--json]` runs the same over every account from the terminal.

## Keyboard

Global handler in the mail shell. Every bindable command is declared once in `components/mail/keys/commands.ts` with a stable id, a group, a scope (mail or compose) and its default keys; bindings, button shortcut segments, the palette, the status line and the `?` map all read the effective keys from there. The defaults are customisable in settings (keyboard): overrides live in the `keybindings` table (command id, keys), only where they differ from the defaults, and the mail layout loads them. Settings refuses reserved keys and any clash (same sequence, or one a prefix of the other) within a scope, offering a swap when one action holds the key. Default map:

```
j / k         next / previous thread
← / →         focus rail / list / reading pane (→ in the list opens the thread)
↑ / ↓         move in the focused pane: rail items, threads, or scroll and step messages
enter         open thread
esc           back to list
e             archive
r / a / f     reply / reply all / forward
s             snooze (opens picker, with needs-reply toggle)
w             work / done (done archives and leaves Work)
m then i/w/n/p/r  move to inbox / work / news / paper trail / receipts (menu under the bucket badge; same bucket confirms an AI placement)
x             keep out (from triage)
i             let in (from triage)
u             unsubscribe (one-click, else mailto, else opens the page)
#             delete (to trash)
z / cmd+z     undo last
g then i/t/n/p/r  go to bucket, g w work, g d trash (snoozed and settings bindable, unbound)
cmd+k         palette (also over compose)
/             search
c             compose
?             show this map
              toggle radio: bindable, unbound
```

## Compose

Tiptap editor with the allowed marks only. On send: HTML plus a generated text alternative, signature for the selected account appended, sent via Gmail send with the thread id for replies. Account selection: reply uses the thread's account, new compose defaults to the last active account stored in local state.

## Rendering

Server sanitizes HTML on ingest and stores it. The reading pane renders it in an iframe with `sandbox` and a strict CSP, no remote images unless the sender or message is allowed. Dark rendering: a light-background email is inverted with a hue rotation filter, and an email that declares a dark color scheme is left alone. Attachments list from metadata and open in the attachment viewer, which reads the bytes on demand through `/api/attachments/[id]` (fetched from Gmail, never stored). Only the `INLINE_ATTACHMENT_TYPES` allowlist previews (images, PDF, text served as `text/plain`); HTML and SVG never render. The route answers `Range` requests, and files over 4 MB come down in 4 MB ranges put back together in the browser, so no response passes Vercel's 4.5 MB function body cap. Seeded demo attachments (`seed-att-` ids) get generated bytes instead of a Gmail fetch.

## Mobile

Same app, responsive. Below 768px the shell becomes list-then-thread with a back header. Touch rows at 44px. Compose is a full-screen sheet. Palette works but is not the primary path. Install as a home-screen web app through a manifest.

## Environment

```
DATABASE_URL
GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET
GOOGLE_REDIRECT_URI
TOKEN_ENCRYPTION_KEY
ANTHROPIC_API_KEY
AI_GATEWAY_API_KEY    optional: embeddings; unset keeps keyword-only search and enqueues no embed jobs
JEV_API_KEY           TypeSafe key for the second opinion, optional: without it suggestions stay suggestions
SYNC_SECRET
CRON_SECRET           production only, identical to SYNC_SECRET for Vercel cron authentication
ALLOWED_EMAILS        comma-separated Google accounts allowed to log in
SESSION_SECRET        signs the session cookie, 32+ characters
LOGIN_REDIRECT_URI    optional, defaults to /api/auth/login/callback on GOOGLE_REDIRECT_URI's origin
AUTH_DISABLED         dev only, 1 skips the login gate, ignored in production
```

Optional settings (`CONNECTABLE_EMAILS`, `GOOGLE_TOKEN_LIFETIME_DAYS`, `GMAIL_LABEL_PREFIX`, `MAIL_LOCALE`) keep their defaults when unset. [DEPLOY.md](DEPLOY.md) lists every variable.

## Login gate

`proxy.ts` sits in front of every page, route handler and server action. Without a valid session, pages redirect to `/login` and everything else (API routes, server action posts) gets 401. Exempt: `/login`, `/api/auth/login/*`, `/api/sync` (bearer `SYNC_SECRET`) and static assets, manifest and icons. Connecting a Gmail account needs a session like any other page.

Login is Google sign-in on the same OAuth client with `openid email profile` only, its own callback at `/api/auth/login/callback`. The verified email must be in `ALLOWED_EMAILS`. The session is an HMAC-signed cookie (`email.issuedAt.mac`), httpOnly, secure on https, SameSite lax, 90 days, renewed when older than 45 days. Removing an email from the allowlist ends its sessions. No user table. Logout is in the palette.

## Hosting

Same code locally and hosted; moving between them is configuration, not a rewrite. Node.js 24 (`.nvmrc`, `engines` in package.json).

- Locally: Docker Postgres, `pnpm dev`, and `pnpm sync` looping every 5 minutes.
- Hosted: Vercel for the app and a managed Postgres such as Neon. `vercel.ts` schedules `GET /api/sync` every 10 minutes, so a Neon compute can scale to zero between passes, and the route allows `maxDuration = 300`. Vercel cron sends `Authorization: Bearer <CRON_SECRET>`, so `CRON_SECRET` is set to the same value as `SYNC_SECRET`.
- `DATABASE_URL` must be a direct (unpooled) connection. Sync holds session-level advisory locks on a reserved connection, and transaction pooling cannot keep them.
- Migrations are applied by hand with `pnpm db:migrate` against the target database. The build does not run them.
- Run one sync writer per database: the cron or `pnpm sync`, not both.

Step-by-step setup for a new deployment is in [DEPLOY.md](DEPLOY.md).

## Build order

1. Scaffold: Next.js, Tailwind, shadcn, Drizzle, Docker compose, env, DESIGN.md tokens as CSS variables.
2. Accounts: OAuth flow, token storage, multiple accounts connected.
3. Sync: history polling, message storage, sanitize, `pnpm sync` loop, refresh route.
4. Shell: three panes, bucket rail, thread list, reading pane, status line, keyboard nav. Static buckets from Gmail labels at first.
5. Classify: Claude call, thresholds, corrections, inline notes, triage bucket, write back.
6. Actions: archive, snooze with flag, work, move, undo, Gmail mirror.
7. Compose: Tiptap, signatures, reply all, forward, send.
8. Palette: navigation, full-text search, actions with preview.
9. Backfill year to date, rules in settings.
10. Mobile pass, manifest, polish against DESIGN.md.
11. Unit tests on classify and sync.

Success check: two weeks without opening the Gmail tabs.

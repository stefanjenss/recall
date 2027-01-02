# Technical decisions

Choices made while building the P0 release from [`PRD.md`](PRD.md), and the reasoning behind them. Where this
implementation differs from the PRD's proposed defaults, it says so.

## Stack

| Area       | Choice                                                        | Why                                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| UI         | React 19 + TypeScript 5.9 (strict)                            | The PRD default. TypeScript 7 (the native compiler) was available but is new; 5.9 is the conservative choice.                                                                                          |
| Build      | Vite 7                                                        | The PRD default. Vite 8 was available, but 7.x is a maintained line I can vouch for.                                                                                                                   |
| Storage    | IndexedDB via [`idb`](https://github.com/jakearchibald/idb) 8 | The PRD default. `idb` is a ~1 kB promise wrapper; transactions remain explicit.                                                                                                                       |
| Markdown   | `markdown-it` 14, `html: false`, images disabled              | Escapes raw HTML by design, so no HTML sanitizer is needed. Link protocols are restricted to http(s), mailto, and relative links. Images are disabled so card content never triggers network requests. |
| Fonts      | DM Sans, bundled via `@fontsource`                            | SIL Open Font License. Self-hosting means no Google Fonts requests, keeping the "no external calls" promise.                                                                                           |
| Routing    | Hand-written hash router (`src/app/router.ts`)                | Seven routes don't justify a dependency, and hash routing works on any static host without rewrites.                                                                                                   |
| Unit tests | Vitest 3.2 + `fake-indexeddb`                                 | Vitest 4 hit an npm resolver bug (`Cannot read properties of null (reading 'edgesOut')`) through its optional peers; 3.2 installs cleanly and supports Vite 7.                                         |
| E2E tests  | Playwright 1.56 + `@axe-core/playwright`                      | Pinned to match the Chromium build in the development container. A package `override` keeps axe on the same `playwright-core`.                                                                         |
| Formatting | Prettier                                                      | No ESLint yet: strict TypeScript catches most of what lint would, and fewer tools means less to maintain. Easy to add later.                                                                           |

All dependency versions are pinned exactly in `package.json`, and `package-lock.json` is committed.

## Architecture

- **The domain is pure.** `src/domain` has no I/O. The scheduler takes `(schedule, rating, now)` and returns a new
  schedule, so the interval previews on the rating buttons and the committed result come from the same function.
- **One storage module.** Only `src/storage/repository.ts` touches IndexedDB. Screens call repository methods and then
  `refresh()` the in-memory workspace.
- **Cards and schedules are separate stores.** Content edits never touch scheduling state, and the schedule's
  `stateVersion` works as a clean optimistic-concurrency token.
- **Atomic, idempotent reviews.** `commitReview` inserts the review, advances the schedule, and moves the session
  forward in a single readwrite transaction. The review ID _is_ the attempt ID, and it's inserted with `add` (not
  `put`), so a retry can never create a second event. A retried commit returns the review that already exists.
- **Concurrency.** A commit is rejected as stale when the schedule's `stateVersion` or the card's `contentVersion`
  differs from what the attempt started with, or when the card has since been paused or deleted. The learner sees what
  changed and can load the updated card (their draft is kept), skip it, or reload the session. IndexedDB serializes
  overlapping readwrite transactions, so the check and the write can't interleave across tabs.
- **One active session.** Starting a second session while one is active is refused; Today offers Resume or End
  instead. The queue is captured at start, and cards that become ineligible before their turn are skipped and recorded
  in the session results.
- **Cross-tab freshness.** A `BroadcastChannel` tells other tabs to reload after each write. Practice notices when
  another tab has moved the session on and asks the learner to reload rather than letting them rate a stale card.
- **Drafts.** The in-progress answer and confidence are saved to the session record 400 ms after typing stops, and
  again on `pagehide` and when the tab is hidden. Revealing freezes them; later draft writes for that attempt are
  ignored.

## Product decisions within the PRD's latitude

- **Queue mixing follows PRD §8 literally.** Within the established-due group, then the new group, cards are sorted by
  due time (ID tie-break) and each pick prefers a topic different from the previous card, searching the whole group.
  With a large single-topic backlog, a less-overdue card from another topic can therefore enter the session ahead of
  older same-topic cards. That trade favors interleaving, and every due card is still reached in later sessions.
- **Ease is rounded to two decimals** after each change, so repeated adjustments don't drift (2.5 − 0.15 is exactly
  2.35, not 2.3499999…). Intervals follow the PRD's rounding rules exactly.
- **Soft delete.** Deleting a card sets `deletedAt`; it disappears from every learner-facing view, but its review
  history and snapshots stay for Progress, as the PRD requires. "Delete all data" removes everything.
- **Duplicate detection** compares normalized question text (trimmed, whitespace collapsed, case-insensitive).
  Duplicates are skipped by default; the learner can keep each one deliberately.
- **Large imports** are reviewed and committed in batches of 100, as the PRD requires, rather than rejected outright.
  Each batch gets its own idempotency key when it's previewed.
- **Topic and source are trimmed; question and answer are never modified.** A blank topic becomes "General".
- **Character limits count Unicode code points**, so an emoji counts as one character.
- **Reading size** scales the root font size (100%, 112.5%, 125%). The whole interface scales, not just study text.
- **Persistent storage** is requested automatically once the collection has a card, and on demand from Settings.
  Denial is reported plainly.
- **Mobile navigation** is a floating bottom tab bar (Today, Cards, Add, Progress) plus a More button that opens a small
  sheet with The method and Settings. The sheet is a disclosure, not a modal, so it never traps focus; Escape closes it.
- **Spelling** is American English.

## Quick checks (October 2026)

The owner asked for a "lazy mode": answer a multiple-choice version of a card instead of recalling it, weighted less, and
usable only once or twice in a row. PRD §7 and §8 have the spec; these are the calls made while building it.

- **Name.** The UI calls it "Quick check", described as "Multiple choice · recognition, not recall". The copy rules favor
  plain honesty over a self-deprecating label.
- **One mode per session.** Today offers Full recall or Quick check before starting, and `Session.mode` never changes.
- **Show options, per card.** Added after the first release: inside a full-recall session, a card that has options and
  is under the quick-check limit offers a quiet "Show options" beside Reveal answer, before reveal only. Scoring is
  decided per review, not per session: the switch converts the current attempt (same ID, shuffled `options`,
  `picked: null`) in one transaction, guarded like a commit (deleted, paused, reviewed elsewhere, edited), and the pick
  then goes through `commitQuickCheck`, so the review is `mode: 'quick-check'`, the schedule uses the quick-check rule,
  and the switch counts toward the 2-in-a-row limit. The session stays `mode: 'recall'`; its summary lists switched
  cards on their own line. The switch is one way, because once the options are on screen a full recall would be
  recognition anyway.
  The switch writes only the active session, which doesn't sync; the review and the finished session sync like any
  others, and pass the server's per-record checks.
- **What happens to a typed draft on a switch.** It's kept: the response and confidence typed before the switch are
  frozen onto the attempt and saved with the quick-check review, then shown beside the result as "What you typed
  first". Discarding the learner's words would break the rule that a draft is never lost, and the review's `response`
  field already exists. They aren't scored: correctness comes only from the pick, and quick checks stay out of the
  confidence table.
- **The weighting.** A correct pick leaves interval, ease, and review count alone and brings the card back in
  min(2, max(1, floor(I))) days: never sooner than a day, never later than the card's current interval or 2 days. A
  wrong pick is a full Again, ease penalty and lapse included, because missing with the answer on screen is strong
  evidence. After 2 quick checks in a row the card is recall-only until a full review.
- **Pick, then continue.** Picking freezes the attempt (like Reveal) and shows the result; Continue commits. This reuses
  the existing commit path, so idempotency, stale-version checks, and draft recovery behave exactly as in full recall,
  and the result survives a reload. Option buttons pick on the first click with no separate Check step; "your first
  pick counts" is stated on screen.
- **Correctness is decided at commit**, against the card, after the `contentVersion` check, so an edit made in another
  tab can't produce a wrong verdict.
- **Shuffling** happens once, when the attempt is created, and the order is stored on the attempt. The domain helper
  takes an injected random function; the repository passes `Math.random`.
- **Options:** one correct and one to three wrong, each up to 500 characters. The editor shows three wrong-option
  fields and drops blank ones. Options render as inline Markdown (code, emphasis) without links, because they sit
  inside buttons.
- **Scheduler version.** The rating rules didn't change, but due times no longer always equal last review plus
  interval, and schedules gained a counter, so this is `recall-sm2-v2` with a relabel-only migration, per the project
  rule. `Review.schedulerVersion` is typed as a string because older reviews correctly keep `recall-sm2-v1`.
- **Sync.** Quick checks change record shapes that the sync server validates, and the sync design never resends a
  record the server rejected. A server without quick-check support would reject new schedules and quick-check reviews
  for good. So the sync protocol moved to 2, and the version is in the API path: a device and a server on different
  versions refuse each other's requests before any record moves, with a message saying what to update, and the device
  keeps its changes. The server's SQLite migration and devices' pulls apply the same record upgrades as IndexedDB and
  backup restore. Storage became schema 3, since sync had already taken schema 2 for its outbox.
- **Metrics.** Quick checks count toward activity, totals, and the streak (they are practice), and are reported on their
  own line in Progress. They are excluded from the self-rated Good/Easy share and the confidence table.

## Options for existing cards (October 2026)

The owner's collection predates options, so quick checks couldn't use any of it, and options could only be added one
card at a time in the editor. A content import can't help: it always creates cards, and matching questions are skipped
as duplicates. Add knowledge → Add options fills the gap. DATA.md has the format.

- **Matched by ID, not by question.** The prompt carries each card's ID and the reply must copy it back. IDs survive
  edits and duplicate questions; matching on question text would break on either. The prompt also carries the topic,
  which helps the assistant pick plausible wrong options.
- **The same guidance.** The option-writing rules are one block shared by the card prompt and the options prompt, so
  they can't drift apart. The card prompt's text didn't change.
- **The same validation.** Each entry is validated with `validateCardInput` against the card's current content, the
  path a single edit takes, so bulk and one-at-a-time options follow identical rules.
- **Valid entries save; invalid ones are skipped.** Unlike a content import, an error doesn't block the batch: these
  entries add to existing cards rather than create content, the bad ones are listed with their reason, and asking the
  assistant again for those cards is the natural fix. Inline editing of entries wasn't built; the card editor is there.
- **Replacing is opt-in.** The export lists only cards without options, but a card can gain options between export and
  paste (in another tab, or on another device). Overwriting options the learner wrote is the riskier mistake, so a
  card's own options stay unless the learner ticks "Replace the current options". This matches content import, where
  duplicates are skipped unless kept.
- **A content edit.** Adding options bumps `contentVersion`, the same as saving the card editor, so an attempt in
  progress goes stale and reloads with the new content instead of committing against a version it didn't show.
  Schedules and review history are untouched; options don't change what the learner knows.
- **One transaction, guarded by version.** Every included card is written together, or none. Each update names the
  `contentVersion` the preview showed; a card edited or deleted since then is skipped and reported rather than
  overwritten. The idempotency key reuses `importBatches`, which already plays this role for content imports.
- **Up to 100 per prompt, 25 by default.** Assistants answer smaller batches in full more reliably. After a save, the
  next prompt automatically holds the next cards without options.
- **Today links to it** when due cards are left out of a quick check for lack of options.

## Performance

`scripts/perf-check.mjs` restores a synthetic backup of 5,000 cards and 20,000 reviews, then times interactions end to
end, Playwright overhead included. Measured in the development container (4 vCPU Intel Xeon @ 2.1 GHz, headless Chromium
141, Linux):

| Interaction                                  | Time          |
| -------------------------------------------- | ------------- |
| Navigate Today → Collection (first 100 rows) | 99 ms         |
| Search the collection                        | 36 ms         |
| Clear search (all 5,000 match)               | 54 ms         |
| Filter by topic / by status                  | 61 ms / 36 ms |
| Navigate to Progress                         | 76 ms         |
| Start a 20-card session                      | 224 ms        |
| Reveal + rate → next card                    | 132 ms        |
| Cold page load to Today                      | 889 ms        |
| Validate a backup (dry run)                  | 417 ms        |
| Restore 25,000 records                       | 14.4 s        |

Ordinary navigation and filtering stay under the PRD's proposed 200 ms target. Starting a session and a cold load are
above it. That's acceptable for occasional actions, but it's measured and noted rather than claimed as met. A restore
this large is a one-off; the dialog warns that big restores can take up to a minute. A phone will be slower than this
container.

Changes made because of these measurements: restores queue all inserts at once instead of awaiting each; calendar-day
lookups are cached in 15-minute buckets; review history is read in its own transaction so it never delays session
writes; and Practice refreshes the workspace only after its first card is on screen.

## Hosting and offline

- **GitHub Pages**, deployed by `.github/workflows/deploy.yml` on every push to `main` after `npm run check` passes. The
  app is static and the data lives in each browser, so it needs no server of its own. The home server (the owner's
  Ubuntu box with Docker and Tailscale) runs the optional sync server (see [Sync](#sync)) and also runs the AI
  feedback proxy (see [AI feedback](#ai-feedback-november-2026)).
- **A hand-written service worker** instead of `vite-plugin-pwa`/Workbox. It's about 60 lines, adds no dependencies, and
  does one thing. A small Vite plugin in `vite.config.ts` writes `dist/sw.js` after each build, listing every output file
  (except legacy `.woff` fonts; every browser with service workers uses `.woff2`) and a version hash of their contents.
- **Precache everything, serve cache-first, update on request.** Each build gets its own cache (`recall-<hash>`).
  Install fetches with `cache: 'reload'` so a new version never stores a stale `index.html` from the HTTP cache. A new
  worker waits until the learner clicks **Reload now**. Swapping versions on its own could change the app in the middle
  of a session. Old caches are deleted on activation.
- **`index.html` is cache-first too, not network-first.** Network-first would make every load wait on the host, and on
  a phone whose home server is asleep or whose Tailscale link is half up that wait can last until a timeout. It would
  also mix a new `index.html` with the old worker's cached files. A cache-first shell isn't stale for long: the browser
  checks `sw.js` on every load, bypassing the HTTP cache, and the app checks again when it comes back to the
  foreground after 30 minutes.
- **Only the app's own files go through the worker.** It answers navigations (always `index.html`, since routing is by
  hash) and files in this build's precache list. Everything else goes to the network untouched, including other
  origins and the sync server's API (`api/` next to the app, or `/api/` at the root). Opening `/api/health` in a tab
  still reaches the server rather than the cached app.
- **Secure contexts only.** Browsers allow service workers only on HTTPS and `localhost`, so a plain-HTTP address
  (such as a tailnet IP without Tailscale Serve) works online but not offline. Settings says so instead of blaming the
  browser.
- **`ignoreVary` on cache lookups.** Some servers send `Vary: Origin`, and Vite's module script and stylesheet tags
  are requested with an `Origin` header the precache requests didn't have. Without it, offline loads failed. The
  end-to-end test caught this.
- Registered only in production builds, so `npm run dev` is never served stale code.

## Sync

Added after P0 as the PRD's P2 "sync across devices", scoped to one person with their own server. Setup and behavior
are in [SYNC.md](SYNC.md), formats in [DATA.md](DATA.md#sync). The PRD asks that a server-backed scope change document
authentication, storage, backups, running cost, and the reason; those are covered here and in SYNC.md.

- **Why a self-hosted server.** The goal is one person's phone and laptop sharing one collection, and the learner
  already runs a home server. A server they own keeps the "nothing goes to anyone else" promise, has no hosting cost
  beyond the machine that's already on, and needs no accounts. Hosted multi-user sync stays out of scope.
- **Offline first.** IndexedDB remains the source of truth on each device; the app works the same with the server
  down. Sync copies records between full replicas instead of moving storage to the server.
- **Record-level last-writer-wins, decided by the server.** Each record travels whole with a hybrid logical clock stamp.
  The server applies a few pure rules (`src/sync/merge.ts`): the later stamp wins, reviews never change once stored, and
  a delete beats a concurrent edit. Devices accept whatever the server stores unless they hold a newer local change.
  The server is the single place conflicts are resolved, so devices converge even when the rules combine fields. That
  rules out per-field merging (for example, a pause on one device and a review on another: the later schedule wins
  whole). For one person, conflicting edits need two devices changing the same card while one is offline, so whole
  records are an acceptable trade for a much simpler design.
- **Hybrid logical clock, not plain timestamps.** Wall clocks on two devices can differ by seconds. The HLC makes any
  change made after seeing another device's change sort later, regardless of skew. The server refuses stamps more than a
  day ahead of its clock, so a device with a badly wrong date can't override everything.
- **Outbox in the same transaction.** Every repository write that changes a synced record also queues it in `outbox`
  in the same IndexedDB transaction, so a crash can't lose a change or sync a change that didn't commit. All writes
  already go through `repository.ts`, so this needed no changes in screens. The outbox is only written while connected;
  connecting queues every existing record, stamped with when it last changed.
- **Active sessions stay local.** A session in progress holds a draft and a queue built on one device; syncing it would
  mean two devices sharing one "active session" and breaking the at-most-one-active rule. Reviews sync as they happen;
  the session record follows when it ends.
- **Pull by sequence number, without echoes.** Every write on the server gets the next sequence number, so a device
  pulls "everything since N" and never misses a change. Rows remember which device wrote them as-is; that device isn't
  sent them back, which keeps a first upload of a large collection from downloading it all again. Because of this, a
  device gets a fresh ID on every connection.
- **Joining is explicit.** When both the device and the server have data, the learner chooses: take the server's copy
  (the usual way to add a device), combine, or replace the server's copy. Replacing makes the server save a JSON backup
  first and changes its ID, so other devices stop and ask to reconnect rather than silently mixing old and new data.
  Restoring a backup on a device disconnects it for the same reason.
- **Server stack.** Node's built-in `node:sqlite` and `node:http`, bundled with Vite into one file with no runtime
  dependencies, so the home server needs only Node 22.13+ or Docker. `node:sqlite` still prints an experimental
  warning; it's stable enough for a single-user store and is suppressed in the provided start commands. The server
  reuses `src/content/backup.ts` to validate every incoming record and to write backups in the format the app restores.
- **Auth.** One random 256-bit key, compared in constant time and sent only in a header. That's enough for a
  single-user server reachable only on a private tailnet. It is not per-device: revoking one device means changing the
  key on all of them.
- **Same-origin by default.** The server serves the built app as well as the API, which avoids CORS, mixed-content
  blocking, and Chrome's private-network prompts, and lets the app ship a strict Content Security Policy. The service
  worker caches that copy too, so it still opens when the server is unreachable. The GitHub Pages copy can sync as well
  once its origin is allowed with `RECALL_ALLOWED_ORIGINS`.
- **Not done:** per-device keys, pairing by QR code, end-to-end encryption of the server copy, and automatic
  server-side backup rotation (the `backup` command plus cron covers it).

## Visual redesign (November 2026)

The owner asked for a look inspired by Monzo's app: friendlier, bolder, with gradients and glassy depth. It replaces the
original cream-and-green editorial design (serif headings, 2px corners, ruled rows).

- **Borrow the structure, not the brand.** Rounded cards on a soft background, one bold sans serif, pill buttons, a
  feed of rows, a floating tab bar, and a large headline figure come from that inspiration. The palette, logo, and
  typeface are Recall's own, so the app doesn't read as a clone.
- **Palette.** Ink `#0e211b`, off-white `#f3f5f1`, white cards, and one accent green `#08703f`, with mint `#7be3a8`
  for highlights on ink. The accent is slightly darker than first drawn so links keep 4.5:1 on the mint wash.
- **One typeface.** DM Sans everywhere; Libre Caslon Display was removed. Study text sizes are unchanged.
- **Gradients.** A mint wash with a faint warm glow behind the top 30rem of every page, and a gradient on the Today
  hero. Nothing else is graded except a slight shade on primary buttons.
- **Glass.** The tab bar, the phone's top controls, the More sheet, the desktop sidebar, panels, and stat tiles are
  translucent with a backdrop blur. The practice card and lists stay opaque so study text never sits on a blur.
  `prefers-reduced-transparency` swaps the glass tokens for solid paper.
- **Top controls scroll away.** On phones the wordmark and due count are separate pills, not a sticky bar, so they
  never cover content. The tab bar is the fixed navigation.
- **No tab bar during practice.** One question at a time; the wordmark and End session lead out.
- **Short tab labels.** "Cards" and "Add" stand for Collection and Add knowledge, because five full names don't fit at
  320px. Below 344px the labels drop to 13px, the one place under the 14px metadata minimum.
- **Option groups wrap.** Segmented options keep each label on one line and wrap as whole options when a row is full.
- **State is never color alone.** The current tab is bold on a tinted pill; a checked option has a filled radio mark
  and a heavier border; ratings pair a colored dot with a label and description; quick-check results carry a mark and
  the words "Correct answer" or "Your pick".

Contrast (WCAG ratio; 4.5:1 needed for text, 3:1 for control borders). axe cannot measure text over gradients or blur,
so the wash and hero rows were calculated by hand against the darkest or lightest point the text can sit on.

| Pair                                        | Ratio     |
| ------------------------------------------- | --------- |
| Ink on background                           | 15.3      |
| Ink on the wash (top, `#c9f0d9`)            | 13.5      |
| Secondary text on background                | 8.1       |
| Secondary text on white                     | 8.9       |
| Secondary text on the wash (top)            | 7.2       |
| Secondary text on mint-soft / warn-soft     | 7.9       |
| Accent green on white                       | 6.2       |
| Accent green on background                  | 5.6       |
| Accent green on the wash (top)              | 5.0       |
| Accent green on mint-soft                   | 5.5       |
| White on accent green (button, lighter end) | 5.3       |
| White on the hero (lightest end, `#17503a`) | 9.4       |
| Hero secondary text on the hero (lightest)  | 6.0       |
| Mint on the hero (lightest)                 | 6.0       |
| Danger on white / on danger-soft            | 6.5 / 5.6 |
| Warning text on warn-soft                   | 6.4       |
| Control border on white                     | 3.6       |

## Review reminders (December 2026)

- **The sync server sends them.** A web app can't schedule its own notification on iPhone, so something that's always
  on has to. The server already knows what's due. Without a sync server there are no reminders.
- **One a day, only when cards are due,** with counts and no card text. A late server catches up within three hours
  rather than notifying at an odd time.
- **One payload, two readers.** Safari 18.4 and later shows a Declarative Web Push without running any code; other browsers pass
  the same JSON to the service worker. `app_badge` sits at the top level, where WebKit's parser reads it.
- **No new dependency.** Encryption (RFC 8291) and signing (RFC 8292) are about 100 lines on `node:crypto`, checked against
  the RFC's worked example. The server sends only to known push services, so a request can't aim it at the home network.
- **Turning off works from either side.** The app asks the server to forget the device and ends the browser's subscription,
  which makes the push service answer "gone". It warns only if both fail, and never blocks disconnecting or deleting.

## AI feedback (November 2026)

PRD section 9, P1. The owner authorized the route on 2026-11-12: a proxy on the self-hosted sync server that can reach
Claude, a local model on the home server, or a hosted open-model provider, with Claude Haiku 5.5 as the default Claude
model. Setup is in [AI.md](AI.md).

- **A proxy on the sync server.** A static site can't hold a provider key, and the owner already runs this server on a
  private tailnet. It gains three routes under `/api/ai/v1/`, guarded by the sync key. The provider key is read from
  the server's environment and goes nowhere else. The server stores nothing about a request.
- **What the learner was shown is what is used.** The info route names the server's setup with `configId`, a hash of
  provider, model, and address (not the key, so rotating it changes nothing). Grade and draft requests carry back the
  one the page displayed, and the server refuses a mismatch with `ai-config-changed` before contacting any provider;
  the app then checks again and shows the new destination before the learner can retry. Otherwise an open tab could
  send answers to a hosted provider after the server was switched from a local model, under the old disclosure. For the
  same reason the Anthropic adapter's address is fixed, so `ANTHROPIC_BASE_URL` or an SDK profile can't redirect it.
- **Two adapters cover three routes.** `anthropic` uses the official SDK, bundled into the single server file, with a
  JSON-schema output format. `openai-compatible` speaks Chat Completions, which Ollama and the hosted open-model
  providers share, so a local model and a hosted one differ only in address and key. It asks for a strict schema and
  falls back to JSON mode when a provider refuses one. Both feed the same validator.
- **The model reports; the app decides.** The reply holds a result per rubric criterion with evidence, wrong claims,
  whether one materially contradicts the reference, and which listed misconceptions the answer asserts. It has no
  score, label, or rating. `src/domain/grading.ts` validates every ID, enum, and length, rejects the whole reply on any
  failure, and computes coverage, label, and suggestion with the PRD's thresholds. A misconception the reply names must
  be one the rubric lists (matched ignoring case, spacing, and end punctuation) and is stored in the rubric's words; an
  invented one would force Incorrect, so it rejects the reply. The server validates before
  answering and the browser validates again before displaying. Easy is never suggested.
- **`contradictsReference` is an addition to the PRD's suggested contract.** The PRD makes "a material factual
  contradiction" Incorrect, but a list of incorrect claims doesn't say which are material. One boolean does, and keeps
  the schema simple enough for small local models. `uncertaintyReason` travels as an empty string rather than null for
  the same reason, and is stored as null.
- **Untrusted content.** The question, reference, rubric, and answer go in the user message as one JSON object, so an
  answer can't close a delimiter and start giving orders. The instructions say that none of it is addressed to the
  grader. The model has no tools. Whatever it replies must still pass validation, so the worst an injection can do is
  get an answer graded wrongly, which the learner sees next to the reference and can override.
- **Explicit, once.** Nothing is sent on reveal; the learner chooses Get AI feedback, under a line naming what is sent
  and to which model. An assessment's ID is the attempt ID, inserted with `add`, so an attempt is graded at most once
  on a device. The server also caches by request content and shares in-flight requests, so a double click or a retry
  after a dropped connection doesn't pay twice. Failures aren't cached. A daily cap bounds a runaway; it counts every
  provider request, the JSON-mode fallback included, and the Anthropic SDK's automatic retry is off, so a retry is the
  learner's choice and is counted.
- **Bound to what was graded.** A result is discarded unless it names the same attempt, card version, and rubric
  version, and it is stored only if the attempt is still current and revealed, the card version still matches, and the
  stored rubric is the one graded: same version and same content, since two devices can each save a version 2 and sync
  can swap one for the other mid-request. The assessment keeps a copy of the rubric it used.
- **The rating stays the learner's.** Storing an assessment touches no schedule. The suggested rating is marked on its
  button in words; any button commits as before. The commit copies the chosen rating onto the assessment as
  `finalRating`, with an optional reason when it differs, in the same transaction as the review.
- **A rubric saved mid-attempt waits.** AI feedback uses a rubric only if it was saved before the attempt began, so a
  rubric can't be written to fit an answer already given (PRD: "before the attempt begins").
- **Rubric edits aren't content edits.** A rubric has its own version and doesn't bump the card's `contentVersion`, so
  editing one never invalidates an attempt or a schedule. One rubric per card, keyed by the card ID, which makes
  last-writer-wins sync per card. Saving is what marks a rubric reviewed; a model's draft is only form state until then.
- **No schema, backup, or protocol version change.** The `rubrics` and `assessments` stores, their indexes, their
  places in the backup format, and their sync stores were reserved from the start and were always empty, so there was
  nothing to migrate. They gained strict validation. A stored rubric must already be in the form the editor saves
  (every list present, text trimmed, an ID on every criterion), because the app reads it as is; a backup or sync change
  with anything else is refused rather than repaired. An older server accepts the new records (it only checked for an
  ID), and an older app ignores them.
- **The on/off switch is per device and not synced.** `Preferences.aiMode` is validated as `"disabled"` by every
  existing server and backup reader, so widening it would have meant a sync protocol bump and a backup format bump for
  a setting that is really about one device's connection. It lives in `meta` instead, like the sync settings.
- **External mode** copies a prompt and records nothing, as the PRD requires for the manual path.
- **Progress** shows AI results in their own section with sample sizes, excludes unable-to-assess from the label
  shares, and reports how often the learner's rating matched the suggestion. Self-rating figures don't include them.
- **Verification.** Unit, server, and end-to-end tests use a scripted model. `npm run test:ai-real` runs the curated
  fixtures against a real provider; see [ACCEPTANCE.md](ACCEPTANCE.md) for whether that has been done.
- **Not done:** bulk rubric drafting for existing cards, in-app card generation, per-criterion editing of a result,
  and a persistent server-side request count (the daily cap resets on restart).

## iPad mini (November 2026)

The owner asked for Recall to work on an iPad mini. Its window is 744×1133 points in portrait (768×1024 on models
before 2021), and the same turned sideways.

- **Portrait is the phone layout.** At 744–768 points the app keeps the top pills and the floating tab bar, as the PRD
  asks for tablets. Ratings already sit four across there.
- **Landscape gets the sidebar, which takes 16rem.** That leaves the screens 700–800 points, yet the Add and Edit card
  layouts went to two columns on window width (64rem), so the form was squeezed beside its side panel. Those layouts
  now measure the content column with a container query on `main` (52rem), and Topic and Kind measure the form itself
  (30rem). The side panel moves below the form on an iPad mini in landscape and stays beside it on a desktop window.
  Other breakpoints already fit, so they stay as media queries.
- **The Kind menu shows names only.** Its options read "Recall — retrieve a fact, definition, or rule", which needs
  about 340–430 points at 18px, and beside Topic the menu gets 180–310 points on every iPad and on a desktop window, so
  the chosen kind was cut off mid-word. The menu now lists Recall, Apply, Compare, and Explain, and the chosen kind's
  description sits below it as the menu's accessible description.
- **Hover is for pointers that hover.** Touch screens keep `:hover` after a tap, so a rating, tab, or nav link could
  look chosen until the next tap elsewhere. Hover effects sit inside `@media (hover: hover)`; an iPad with a trackpad
  still gets them.
- **Safe areas.** The sidebar and the main column pad by `env(safe-area-inset-*)` where it's larger than their usual
  padding, which matters only for a Home Screen app whose status bar or home indicator overlaps the page.
- **Testing.** A third Playwright project, **tablet**, runs every spec at 744×1133 with touch, and `tablet.spec.ts` turns
  it to landscape at both sizes and checks the Kind labels fit from 375 to 1440 points wide. That is Chromium
  emulation. By hand, Safari on the iPad mini simulator (iOS 27.2, 756×1158 points) showed the same layouts in both
  orientations, applied the container queries, left fixed bars alone, and reported `(hover: hover)` as false.
- **Helper text is larger and darker.** The owner found it a little small and faint. Hints under labels and options went
  from 14px to 15px (`--text-hint`), and secondary text (`--ink-2`) from `#51605a` to `#3f4d47`, which takes it from
  at least 5.4:1 to at least 7:1 on every light surface. Dates, counts, and other metadata stay at 14px.

## Fill in the blank (December 2026)

- **A text convention, not a field.** `_____` in the question plus a backticked first answer line makes a card fill in
  the blank ([DATA.md](DATA.md#fill-in-the-blank-cards)). Nothing in storage, sync, backups, or the import format
  changed. The cost: an existing card that happens to match gains typed checking.
- **Checked exactly, rated by the learner.** The check never picks or limits a rating. AI feedback isn't offered on
  these cards, because an exact match needs none.
- **No claim after an edit.** If the card changed after the attempt began, a reload shows the new text beside the old
  answer, so practice says it wasn't checked.
- **Two small rendering changes.** Five underscores alone on a line are Markdown for a divider; they now show as the
  blank. List excerpts keep the blank instead of stripping its underscores.
- **The editor keeps the correct option in step** with the missing text while the two agree. If they differ, it says so
  and replaces the option only on request.
- **Deferred:** several blanks, alternative answers, case-insensitive cards, and a session filter.

## Not done, on purpose

- No dark mode. A dark variant should be designed, not inverted.

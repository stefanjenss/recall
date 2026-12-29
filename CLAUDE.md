# Recall — notes for Claude Code

Personal spaced-repetition study app. Static React + TypeScript + Vite site, with data in browser IndexedDB. The product
spec is `docs/PRD.md`; read the relevant section before changing behavior.

## Commands

- `npm run dev`: dev server on :5173
- `npm test`: Vitest unit tests (fake-indexeddb)
- `npm run test:e2e`: Playwright (builds, then serves on :4173; reuses a server that's already running there). The
  sync spec starts its own sync servers on :4300+
- `npm run build:server` / `npm run server`: bundle and run the sync server (`server/`, on :8787, data in `./data`)
- `npm run check`: typecheck + prettier check + unit tests + both builds (what CI runs)
- `npm run format`: Prettier

## Architecture rules

- `src/domain/` is pure: no I/O, no `Date.now()`. Callers pass `now`.
- Only `src/storage/repository.ts` talks to IndexedDB. Multi-record changes go in one `run([...stores], 'readwrite', …)`
  transaction. Never await non-IDB promises inside a transaction callback, or the transaction auto-commits early.
- Review commits are atomic and idempotent: review ID = attempt ID, inserted with `add`; `Schedule.stateVersion` and
  `Card.contentVersion` guard against stale commits.
- After a write, screens call `ws.refresh()`, which reloads the workspace and notifies other tabs over a
  BroadcastChannel.
- Schema changes: bump `DB_VERSION` in `src/storage/db.ts`, add an `if (oldVersion < N)` block, and update
  `docs/DATA.md`. A backup format change bumps `BACKUP_FORMAT_VERSION` and needs a migration path.
- Scheduler changes need a new `schedulerVersion` and a migration. Never silently reinterpret `recall-sm2-v1` data.
- Sync (`docs/SYNC.md`, `docs/DATA.md#sync`): any repository write that changes a synced record must call
  `markChanged` in the same transaction, which needs `'meta'` and `'outbox'` in its store list. `src/sync/` (except
  `client.ts` and `engine.ts`) is shared with the server and must stay pure. Conflict rules live only in
  `src/sync/merge.ts` and run only on the server. Wire format changes bump `SYNC_PROTOCOL`.
- Review reminders (`docs/REMINDERS.md`): the server sends them; `src/domain/reminders.ts` decides when and what. They never
  include card text. Every push must show a notification, or Safari withdraws permission.

## Offline and deployment

- `src/offline/sw.js` is a template; the `recallServiceWorker` plugin in `vite.config.ts` fills in the file list and
  version and writes `dist/sw.js`. It's registered only in production builds, so end-to-end tests run with it.
- New versions wait for the learner's "Reload now"; never call `skipWaiting()` on install.
- The worker answers only navigations and this build's own files. It never handles `api/` (the sync server's API) or
  other origins, so API responses are never cached; `offline.spec.ts` checks this.
- Pushes to `main` deploy to GitHub Pages (`.github/workflows/deploy.yml`).

## UI conventions

- Design tokens live in `src/ui/styles/tokens.css`: a deep ink, a soft off-white, one green accent. Rounded cards
  (`--radius-card`), rounded controls (`--radius`), pill buttons, soft shadows, and DM Sans throughout (bold and tight for
  display copy). 44px minimum touch targets and rem units throughout. Study text: 18px body and inputs, 20px answers,
  26–34px questions.
- Gradients and glass stay quiet: the page wash (`--wash`), the hero (`--hero`), and frosted chrome and panels
  (`--glass*`). Surfaces that hold study text stay opaque. axe can't measure text over gradients or blur, so check new
  pairs by hand against the table in `docs/DECISIONS.md`.
- Phones navigate with the floating tab bar (four tabs plus More); it's hidden during practice. Desktop uses the sidebar.
- iPad mini is a target: portrait (744–768px) gets the phone layout, landscape (1024–1133px) the sidebar, leaving
  screens only 700–800px. A layout with a side column measures the content column (`@container main`), not the window.
- Hover effects go inside `@media (hover: hover)`: touch screens keep `:hover` after a tap.
- Never show state by color alone; pair it with text or shape.
- Keep copy honest: self-ratings are "self-reported", long intervals are "spacing, not mastery", and AI feedback is optional, experimental, and never rates a card.
- American English.

## Verifying UI changes

Run `npm run test:e2e`; it includes axe accessibility checks and a 320px reflow check on every screen, on desktop,
phone, and iPad mini (`tablet`) projects; `tablet.spec.ts` also checks landscape. For visual
review, run `node scripts/screenshots.mjs` against a running preview and look at `docs/screenshots/`.

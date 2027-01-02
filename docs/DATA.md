# Data, storage, and file formats

## IndexedDB schema

Database `recall`, schema version **3** (`src/storage/db.ts`). All timestamps are UTC milliseconds; intervals are days.

| Store           | Key                                      | Indexes                                | Holds                                                                                                                                                                                                                                                                   |
| --------------- | ---------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cards`         | `id`                                     | —                                      | `Card`: topic, question, answer, kind, source, `choices` (multiple-choice options or null), `contentVersion`, created/updated, `deletedAt` (soft delete)                                                                                                                |
| `schedules`     | `cardId`                                 | —                                      | `Schedule`: `dueAt`, `intervalDays`, `ease`, `reviewCount`, `lapseCount`, `paused`, `schedulerVersion`, `stateVersion`, `lastReviewedAt`, `quickChecksSinceRecall`                                                                                                      |
| `reviews`       | `id` (= attempt ID, the idempotency key) | `byCard`, `byCommittedAt`, `bySession` | `Review`: `mode`, response, confidence, rating (full recall) or `quickCheck` (options shown, pick, correct), before/after schedule snapshots, timestamps, content snapshot                                                                                              |
| `sessions`      | `id`                                     | `byStatus`                             | `Session`: `mode`, topics, size, queue (card IDs), index, status, current `attempt` (draft, confidence, reveal state; for a quick check, the shuffled `options` and `picked`), results                                                                                  |
| `reflections`   | `id`                                     | `byCreatedAt`                          | `Reflection`: body, optional session ID                                                                                                                                                                                                                                 |
| `rubrics`       | `id` (= card ID)                         | `byCard`                               | `Rubric`: one per card. `version`, 1–8 `criteria` (ID, description, weight 1–5, required concepts, acceptable alternatives), `criticalMisconceptions`, `reviewed`, created/updated                                                                                      |
| `assessments`   | `id` (= attempt ID = review ID)          | `byAttempt`                            | `Assessment`: an AI evaluation of one attempt. Card and rubric versions, the rubric as graded, criterion results, wrong claims, `score`, `label`, `suggestedRating`, provider/model/prompt version, and the learner's `finalRating` and `overrideReason` once committed |
| `importBatches` | `id`                                     | —                                      | Idempotency keys for content imports and options imports. A runtime cache, excluded from backups                                                                                                                                                                        |
| `meta`          | `key`                                    | —                                      | `preferences`, `lastBackupAt`, `aiMode` (this device's AI feedback setting: `off`, `external`, or `server`); while sync is connected, `syncConfig`, `syncState`, `syncClock` ([Sync](#sync))                                                                            |
| `outbox`        | `id` (`<store>/<key>`)                   | —                                      | Records changed on this device that the sync server hasn't acknowledged yet. Written only while sync is connected                                                                                                                                                       |

Types are defined in `src/domain/types.ts`.

### Invariants

- Every card has exactly one schedule.
- A review and its schedule transition are written in the same transaction. `reviewCount` on a schedule equals the
  number of full-recall reviews plus missed quick checks committed since the card was created or last reset. A correct
  quick check doesn't count. With sync, one exception: if the same card is reviewed on two devices before they sync,
  both reviews are kept but the schedule comes from the later one, so the count is one lower than the history.
- A rubric's ID is its card's ID. Saving a changed rubric increments `version`; it never changes the card's
  `contentVersion` or schedule. A rubric is stored in the form the editor saves it: every list present (possibly
  empty), text trimmed with no blank entries, and an ID on every criterion. A backup or sync change holding anything
  else is refused, as is an assessment whose copy of its rubric isn't in that form.
- An assessment's ID is the attempt it evaluated, which is also the review's ID once the attempt is committed. It is
  written only for the current, revealed attempt, and only if the card version still matches and the stored rubric is
  the one it was graded against (same version and content). Its `criticalMisconceptions` are entries from its rubric's
  list. Writing one never changes a schedule. `score`, `label`, and `suggestedRating` (1–3, never 4) are computed by the app from the
  validated criterion results; an `unable_to_assess` result has `score: null`, `label: "unable"`, no criteria, and no
  suggestion. The review commit copies the learner's rating into `finalRating` in the same transaction.
- `quickChecksSinceRecall` is at most 2. A full-recall review resets it to 0.
- A review has `mode: 'recall'` with a rating 1–4 and `quickCheck: null`, or `mode: 'quick-check'` with
  `rating: null` and a `quickCheck` result. A review's mode is the attempt's, not the session's: a full-recall session
  can hold quick-check reviews for cards switched to their options ("Show options"), and those keep any typed
  `response` and `confidence`.
- An attempt is a quick check exactly when its `options` is non-null.
- `stateVersion` increases on every schedule change (review, pause, resume, reset). `contentVersion` increases on
  every content edit, including options added or replaced through Add options. Attempts record both and are rejected at commit if either has moved.
- At most one session has `status: 'active'`.

### Migrations

`openRecallDb` runs `upgrade(db, oldVersion)` with one `if (oldVersion < N)` block per version. Add a new block for each
schema change; never edit a released one. If another tab opens a newer schema, this tab's connection closes itself and
the app asks the learner to reload.

| Version | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1       | Initial schema                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2       | `outbox` store for sync changes                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 3       | Quick checks. No new stores or indexes; existing records are backfilled in the upgrade transaction: cards get `choices: null`; schedules get `quickChecksSinceRecall: 0` and move to `recall-sm2-v2`; reviews get `mode: 'recall'`, `quickCheck: null`, and `choices: null` in their snapshot; sessions get `mode: 'recall'` and attempts get `options: null`, `picked: null`. The upgrades aren't queued for sync: the sync server applies the same ones to its copy |

The record upgrades live in `src/domain/upgrade.ts` and are shared with backup restore, sync, and the sync server, so a
version 2 database, a version 1 backup, and an older server copy all end up identical.

### Scheduler versioning

Schedules record `schedulerVersion: "recall-sm2-v2"`: the `recall-sm2-v1` rating rules, unchanged, plus the quick-check
rule (PRD §8). Because v2 doesn't reinterpret any v1 value, the migration only relabels v1 schedules and sets their
quick-check counter to 0. Each review keeps the `schedulerVersion` that computed it, so older reviews still say
`recall-sm2-v1`.

A future scheduler (for example FSRS) must use a new version string and an explicit migration. It must not silently
reinterpret existing intervals. Backups with an unknown scheduler version are rejected.

## Full backup — `recall-backup` v2

Produced by Settings → Download full backup (`src/content/backup.ts`).

```json
{
  "format": "recall-backup",
  "formatVersion": 2,
  "exportedAt": "2026-10-15T18:00:00.000Z",
  "schedulerVersion": "recall-sm2-v2",
  "data": {
    "cards": [],
    "schedules": [],
    "reviews": [],
    "sessions": [],
    "reflections": [],
    "rubrics": [],
    "assessments": [],
    "preferences": {
      "schemaVersion": 1,
      "timezone": "America/New_York",
      "readingSize": "standard",
      "sessionSize": 20,
      "aiMode": "disabled"
    }
  }
}
```

It contains no secrets, credentials, or runtime caches (`importBatches`, `lastBackupAt`, the sync settings, key, and
outbox), and not the per-device AI feedback setting. `preferences.aiMode` is a reserved field that is always
`"disabled"`.

`rubrics` and `assessments` were reserved, always-empty lists until AI feedback was built (November 2026). They now
hold records with the shapes above, validated on restore like everything else. The format version is still 2: a backup
written before then restores unchanged, and an older copy of the app restores a newer backup without reading them.

| Format version | Change                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| 1              | Initial format                                                                                           |
| 2              | Quick checks: the same record fields as storage schema 2. Version 1 backups are upgraded during restore. |

### Restore rules

1. File size is checked before parsing (50 MB maximum).
2. **Dry run:** the JSON is parsed and every record is validated: types, enums, numeric ranges, field-length limits,
   duplicate IDs, every card having a schedule, every schedule having a card, and at most one active session. Up to
   25 problems are listed.
3. A `formatVersion` newer than 2 is rejected with a message to update the app. Nothing is dropped or guessed. A
   version 1 backup is upgraded first (the same record upgrades as the storage migration) and then validated as
   version 2.
4. The learner sees record counts for the current workspace and for the backup, and can download a backup of the
   current data first.
5. On confirmation, every store is cleared and repopulated in **one** transaction. A failure leaves the previous
   workspace intact. Restoring also disconnects sync on that device.

## Content export — `recall-v1`

Produced by Collection → Export cards and Settings → Export cards (`src/content/exportContent.ts`). It carries content
only: no schedules or history.

```json
{
  "format": "recall-v1",
  "exportedAt": "2026-10-12T18:00:00.000Z",
  "note": "Content only. Schedules and review history are not included; imported cards start as new.",
  "cards": [
    {
      "topic": "SQL",
      "kind": "apply",
      "question": "…",
      "answer": "…",
      "source": null,
      "choices": { "correct": "…", "distractors": ["…", "…", "…"] }
    }
  ]
}
```

The original Recall app's exact `recall-v1` envelope wasn't available while building this, so the importer accepts
_any_ object with a `cards` array (and a bare array). The export above follows that same shape.

## Content import

Add knowledge → Import cards (`src/content/import.ts`).

- **Sources:** pasted text, or a `.json`, `.tsv`, or `.txt` file up to 2 MB.
- **JSON:** an array of card objects, or an object with a `cards` array. Fields: `question` and `answer` (required);
  `topic` (default `General`), `kind` (`recall`, `apply`, `compare`, or `explain`, case-insensitive, default `recall`),
  `source` (string or null), and `choices` (null, or `{ "correct": "…", "distractors": ["…"] }` with one to three
  wrong options, each up to 500 characters, all different). Options are trimmed and blank wrong options dropped; an
  object with every option blank means no options. Other fields are ignored. A full backup pasted here is redirected
  to Settings.
- **TSV:** one card per line, columns in this order: `question`, `answer`, optional `topic`. TSV can't carry
  multiple-choice options; use JSON for those. A first line reading
  `question<TAB>answer[<TAB>topic]` is treated as a header and skipped. Lines with fewer than 2 or more than 3 columns
  are flagged. `.txt` and pasted text are treated as JSON when they start with `[` or `{`, and as TSV otherwise.
- **Limits:** topic 100 characters, question 3,000, answer 10,000, source 1,000. Over-limit values are errors, never
  truncated.
- **Validation is per batch** (up to 100 cards). Any error blocks the whole batch until each problem card is edited or
  removed, so there are no partial writes.
- **Duplicates** (same normalized question, either already in the collection or earlier in the batch) are flagged and
  skipped unless the learner chooses to keep them.
- **Idempotency:** each previewed batch gets a random ID. Committing records it in `importBatches` in the same
  transaction as the cards, so retrying or double-clicking returns "already imported" instead of adding the cards twice.
- Imported cards start as new and due now.

## Fill-in-the-blank cards

There is no field or card type for these. A card is fill in the blank when its text has this shape
(`src/domain/blank.ts`), so storage, `recall-v1`, backups, and sync carry it unchanged and older clients show it as an
ordinary card:

1. The question, before Markdown, has exactly one run of five or more underscores, and that run is exactly five
   (`_____`). Shorter runs, as in `__init__`, don't count.
2. The answer's first line is only the missing text in backticks. It can't be empty, contain a backtick, start or end
   with a space, or be over 500 characters. Put a blank line before the explanation.
3. If the card has `choices`, `choices.correct` is exactly the same text, without backticks.

````json
{
  "question": "Which keyword tests identity?\n\n```python\nif x _____ None:\n```",
  "answer": "`is`\n\n```python\nif x is None:\n```\n\n`==` can be overridden.",
  "choices": { "correct": "is", "distractors": ["==", "in"] }
}
````

Anything else is an ordinary card. The import preview counts the blanks, and explains a five-underscore question that
doesn't qualify without blocking it. To keep a matching card ordinary, start its answer with other text.

The typed answer is compared after trimming its ends; case, punctuation, and inner spaces count. The result is worked
out for display and never stored: the review keeps the raw `response` and the learner's rating, as for any full recall.

## Options import — `recall-options-v1`

Add knowledge → Add options (`src/content/optionsImport.ts`) gives cards that already exist multiple-choice options,
without creating cards. Step 1 copies a prompt (`buildOptionsPrompt` in `src/content/assistantPrompt.ts`) listing the
active cards that have no options, optionally in one topic, at most 100 at a time:

```json
[{ "id": "8d0c…", "topic": "SQL", "question": "…", "answer": "…" }]
```

The assistant's reply is pasted back in this shape:

```json
{
  "format": "recall-options-v1",
  "options": [{ "id": "8d0c…", "choices": { "correct": "…", "distractors": ["…", "…", "…"] } }]
}
```

- **Shape:** an object with an `options` list (a bare list is accepted too, and `format` may be left out, but any
  other `format` is refused). At most 100 entries. A `cards` list (a content import) or a full backup pasted here is
  redirected. Other fields in an entry, such as a question, are ignored.
- **Matching** is by card `id` only, trimmed. An unknown ID, a deleted card, or a second entry for the same card is
  skipped with a note; the first entry for a card is the one used.
- **Validation:** `choices` is checked by `validateCardInput` together with the card's current content, exactly as an
  edit would be: one correct option and one to three wrong ones, each up to 500 characters, all different; options are
  trimmed and blank wrong ones dropped. `null`, or every option blank, means "no options" and leaves the card as it is.
  An entry with errors is skipped; the valid ones can still be saved.
- **Replacing:** a card that already has different options shows both sets and keeps its own unless the learner ticks
  "Replace the current options". Identical options are skipped. The learner can leave out any ready entry.
- **Saving** (`repository.applyOptions`) writes every included card in one transaction over `cards`, `importBatches`,
  `meta`, and `outbox`. Each update carries the `contentVersion` the preview showed; a card deleted or edited since then
  is skipped and reported. For the rest, only `choices` changes: `contentVersion` goes up by one and `updatedAt` is the
  save time, so attempts in progress on those cards go stale at commit, as after any edit. Questions, answers, and
  schedules are never touched. While sync is connected, each changed card (and nothing else) is queued in the outbox
  in the same transaction.
- **Idempotency:** each preview gets a random ID, recorded in `importBatches` with the changed card IDs. Retrying or
  double-clicking returns "already saved" and changes nothing. An invalid update aborts the whole transaction, so
  nothing is recorded and the same preview can be saved once it's fixed.

## Sync

Optional sync with a server the learner runs; see [SYNC.md](SYNC.md) for setup and behavior. Code: `src/sync/`
(shared, pure: clock, wire format, merge rules; plus the HTTP client and the sync pass), `src/app/sync.tsx` (when to
sync), and `server/` (the server).

### On the device

Every repository write that changes a synced record also puts an entry in `outbox`, in the same transaction, stamped
with the next clock value. A record changed many times has one entry, holding the latest stamp. Active sessions aren't
queued; a session is queued when it completes or ends.

| `meta` key   | Value                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| `syncConfig` | `{ url, key, deviceId, serverId, connectedAt }`. `deviceId` is new on every connection.               |
| `syncState`  | `{ cursor, lastSyncAt, lastError: { kind, message, at } \| null, rejected: { count, lastReason } }`   |
| `syncClock`  | `{ hlc, deviceId }`, the latest clock value issued or seen. Its presence is what turns the outbox on. |

A sync pass pushes queued records in batches. Each batch is acknowledged, and records the server returns are applied, in
one transaction. An outbox entry is removed only if its stamp hasn't changed since it was sent. The pass then pulls
pages of changes since `cursor` and applies each page together with the new cursor. A pulled record is skipped if the
outbox holds a newer local change to it.

### Clock stamps

`<ms, 15 digits>.<counter, at least 6 digits>.<deviceId>`, for example `001791820800000.000002.6f1c…`. Stamps
compare by milliseconds, then counter, then device ID. A local change gets `max(now, last + 1)`. A pulled stamp
advances `last`, so later local changes outrank it.

### Wire format (protocol 2)

All endpoints are under `api/sync/v2/` and need `Authorization: Bearer <key>`. Push and pull also send
`X-Recall-Server: <serverId>`; a mismatch returns `409 server-changed`.

| Endpoint     | Request                                                       | Response                                                                      |
| ------------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `GET info`   | —                                                             | `{ app: "recall-sync", protocol: 2, serverId, serverTime, records, counts }`  |
| `POST push`  | `{ deviceId, changes: [{ store, key, hlc, value }] }` (≤ 500) | `{ results: [{ store, key, hlc, status, reason?, record? }], serverTime }`    |
| `GET pull`   | `?since=<seq>&limit=<n ≤ 2000>&device=<deviceId>`             | `{ changes: [{ store, key, hlc, value, seq }], cursor, more, serverTime }`    |
| `POST reset` | `{ serverId }` (the current one)                              | The new `info`. The old data is saved to `backups/before-reset-*.json` first. |

`GET /api/health` needs no key and returns `{ ok: true, app: "recall-sync" }`.

`store` is one of `cards`, `schedules`, `reviews`, `sessions`, `reflections`, `rubrics`, `assessments`, or
`preferences` (key `preferences`). `value` is the whole record as stored in IndexedDB. Push statuses are `applied`
(stored as sent), `merged` (combined with the server's copy; `record` is the result), `kept` (the server's copy is
newer; `record` is that copy), and `rejected` (invalid; `reason` says why). Changes are validated with the same checks
as a backup restore. Active sessions, keys that don't match their record, and stamps more than a day ahead of the
server's clock are refused. Pull leaves out rows that the asking device wrote as-is.

| Protocol | Change                                                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1        | Initial protocol                                                                                                             |
| 2        | Quick-check record shapes: card `choices`, schedule `quickChecksSinceRecall` and `recall-sm2-v2`, review and session `mode`. |

The protocol version is part of the path, so a device and a server on different versions refuse each other before any
record changes hands. A server answers requests for another version with `404 not-found` and a message telling the
device to reload; a device that gets `404 not-found` from its own version's path reports that the server needs
updating. Either way the device keeps its queued changes. Rejected records are never resent, so this matters: a server
that couldn't read new record shapes would otherwise reject them for good. A device also upgrades any older-shaped
record it pulls before storing it.

### On the server

`<RECALL_DATA_DIR>/recall-sync.sqlite`, schema version 2 (`PRAGMA user_version`), WAL mode. Version 2 rewrites
stored records in the quick-check shape, in place and without new sequence numbers, using the same upgrades as
devices.

| Table       | Columns                                                                                                                                                                                                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `records`   | `store`, `key` (primary key), `seq` (unique, increasing across all writes), `hlc`, `value` (JSON), `origin` (device that wrote it as-is, or null after a merge), `updated_at`                                                                                                      |
| `settings`  | `serverId`, `lastSeq`, `pushKey` (signs review reminders)                                                                                                                                                                                                                          |
| `reminders` | One row per device with review reminders on: push subscription (`endpoint`, `p256dh`, `auth`), `time`, fallback `timezone`, `app_url`, `sent_day` (last daily reminder; kept when the time changes), `handled_day` (a day set aside without sending), `last_sent_at`, `last_error` |

`reminders` is created if missing, without a schema version bump, so an older server can still open the database. It
isn't synced or included in backups, and it and `pushKey` survive a reset.

The reminder API is under `api/reminders/v1/`, uses the sync key, and is separate from the sync protocol. All four calls
are `POST` and answer with the public push key and the device's reminder: `status`, `save`, `test`, and `remove`.
Types are in `src/reminders/protocol.ts`.

Also in the data folder: `sync-key` (unless `RECALL_SYNC_KEY` is set) and `backups/`.

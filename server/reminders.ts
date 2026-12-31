// Daily review reminders. Each device that turned them on has one row: where to
// send, and when. A timer calls `tick`, which sends at most one a day to each
// device, and only when cards are due.

import type { DatabaseSync } from 'node:sqlite';
import {
  countDue,
  handledDayOnSave,
  isReminderOpen,
  REMINDER_WINDOW_MINUTES,
  type ReminderDays,
  reminderText,
  type DueCounts,
} from '../src/domain/reminders';
import { dayKey } from '../src/domain/time';
import type { ReminderState, ReminderStatusResponse, SaveReminderRequest } from '../src/reminders/protocol';
import { createPushKey, createPushSender, publicKeyOf, type PushResult, type PushSender } from './push';
import type { ServerStore } from './store';

const RETRY_MS = 5 * 60_000;
const TEST_TTL_SECONDS = 300;

interface ReminderRow extends SaveReminderRequest, ReminderDays {
  /** Includes tests, so it can't stand in for `sentDay`. */
  lastSentAt: number | null;
  lastError: string | null;
}

export interface ReminderTable {
  all(): ReminderRow[];
  get(endpoint: string): ReminderRow | null;
  /** Keeps `sentDay` when the device already has a reminder, so a new time can't bring a second one that day. */
  save(request: SaveReminderRequest, handledDay: string | null): void;
  /** Fields left out stay as they are. Does nothing if the row is gone. */
  record(endpoint: string, result: { sentAt?: number; error: string | null } & Partial<ReminderDays>): void;
  remove(endpoint: string): void;
}

/**
 * The table is only ever added, never changed in place, so it doesn't bump the
 * schema version: an older server can still open the database after a rollback.
 */
export function openReminderTable(db: DatabaseSync): ReminderTable {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reminders (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      time TEXT NOT NULL,
      timezone TEXT NOT NULL,
      app_url TEXT NOT NULL,
      sent_day TEXT,
      handled_day TEXT,
      last_sent_at INTEGER,
      last_error TEXT
    ) WITHOUT ROWID
  `);
  const columns = `endpoint, p256dh, auth, time, timezone, app_url AS appUrl, sent_day AS sentDay, handled_day AS handledDay,
    last_sent_at AS lastSentAt, last_error AS lastError`;
  const all = db.prepare(`SELECT ${columns} FROM reminders`);
  const get = db.prepare(`SELECT ${columns} FROM reminders WHERE endpoint = ?`);
  const save = db.prepare(
    `INSERT INTO reminders (endpoint, p256dh, auth, time, timezone, app_url, handled_day) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, time = excluded.time,
       timezone = excluded.timezone, app_url = excluded.app_url, handled_day = excluded.handled_day, last_error = NULL`,
  );
  const record = db.prepare(
    `UPDATE reminders SET last_sent_at = coalesce(?, last_sent_at), last_error = ?, sent_day = coalesce(?, sent_day),
       handled_day = coalesce(?, handled_day)
     WHERE endpoint = ?`,
  );
  const remove = db.prepare('DELETE FROM reminders WHERE endpoint = ?');
  return {
    all: () => all.all() as unknown as ReminderRow[],
    get: (endpoint) => (get.get(endpoint) as unknown as ReminderRow | undefined) ?? null,
    save: (r, handledDay) => void save.run(r.endpoint, r.p256dh, r.auth, r.time, r.timezone, r.appUrl, handledDay),
    record: (endpoint, r) => void record.run(r.sentAt ?? null, r.error, r.sentDay ?? null, r.handledDay ?? null, endpoint),
    remove: (endpoint) => void remove.run(endpoint),
  };
}

export interface ReminderService {
  status(endpoint: string | null): ReminderStatusResponse;
  save(request: SaveReminderRequest): ReminderStatusResponse;
  /** null when this server has no reminder for the device. */
  test(endpoint: string): Promise<PushResult | null>;
  remove(endpoint: string): void;
  /** Send whatever is owed now. Safe to call often; overlapping calls are skipped. */
  tick(): Promise<void>;
}

export function createReminderService(
  store: ServerStore,
  opts: { contact: string; now?: () => number; log?: (line: string) => void; fetch?: typeof fetch },
): ReminderService {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  const table = store.reminders;
  const pushKey = store.setting('pushKey', createPushKey);
  const send: PushSender = createPushSender({ pushKey, contact: opts.contact, fetch: opts.fetch, now });
  /** When a device's failed reminder may be tried again. In memory: a restart just tries sooner. */
  const retryAt = new Map<string, number>();
  let ticking = false;

  /**
   * One payload for every browser. Safari 18.4+ reads it as a Declarative Web
   * Push and shows it without running any code; everything else hands it to the
   * service worker (src/offline/sw.js), which reads the same fields.
   */
  function message(text: { title: string; body: string }, appUrl: string, badge: number) {
    return {
      web_push: 8030,
      notification: { ...text, navigate: new URL('#/', appUrl).href, tag: 'recall-reminder', lang: 'en-US' },
      app_badge: badge,
    };
  }

  function dueCounts(at: number, timeZone: string): DueCounts {
    return countDue(store.studyItems(), at, timeZone);
  }

  const zoneOf = (row: { timezone: string }) => store.timezone() ?? row.timezone;

  function status(endpoint: string | null): ReminderStatusResponse {
    const row = endpoint === null ? null : table.get(endpoint);
    const reminder: ReminderState | null = row && { time: row.time, lastSentAt: row.lastSentAt, lastError: row.lastError };
    return { app: 'recall-reminders', publicKey: publicKeyOf(pushKey), reminder };
  }

  /** Record what every send has in common, and drop devices that are gone. */
  function settle(row: ReminderRow, result: PushResult, what: string, day?: string) {
    const host = new URL(row.endpoint).hostname;
    if (result.status === 'gone') {
      table.remove(row.endpoint);
      log(`${what}: a device at ${host} no longer accepts notifications; removed it`);
    } else if (result.status === 'sent') {
      table.record(row.endpoint, { sentAt: now(), error: null, sentDay: day });
      log(`${what}: sent via ${host}`);
    } else {
      table.record(row.endpoint, { error: result.reason, handledDay: result.retry ? undefined : day });
      log(`${what}: failed: ${result.reason}`);
    }
  }

  return {
    status,
    save(request) {
      table.save(request, handledDayOnSave(request.time, now(), zoneOf(request)));
      retryAt.delete(request.endpoint);
      return status(request.endpoint);
    },
    async test(endpoint) {
      const row = table.get(endpoint);
      if (!row) return null;
      const text = { title: 'Reminders are working', body: 'This is a test from your Recall server.' };
      const result = await send(row, message(text, row.appUrl, dueCounts(now(), zoneOf(row)).now), TEST_TTL_SECONDS);
      settle(row, result, 'test notification');
      return result;
    },
    remove(endpoint) {
      table.remove(endpoint);
      retryAt.delete(endpoint);
    },
    async tick() {
      if (ticking) return;
      ticking = true;
      try {
        for (const { endpoint } of table.all()) {
          // Read again: the device may have changed or turned off its reminder while another was being sent.
          const row = table.get(endpoint);
          if (!row) continue;
          const at = now();
          const zone = zoneOf(row);
          if (!isReminderOpen(row.time, row, at, zone) || at < (retryAt.get(row.endpoint) ?? 0)) continue;
          // Nothing due yet: look again on the next tick, until the window closes.
          const due = dueCounts(at, zone);
          if (due.now === 0) continue;
          const result = await send(row, message(reminderText(due), row.appUrl, due.now), REMINDER_WINDOW_MINUTES * 60);
          settle(row, result, 'reminder', dayKey(at, zone));
          if (result.status === 'failed' && result.retry) retryAt.set(row.endpoint, at + RETRY_MS);
          else retryAt.delete(row.endpoint);
        }
      } finally {
        ticking = false;
      }
    },
  };
}

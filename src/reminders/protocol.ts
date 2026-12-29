// Wire format for review reminders, shared by the app and the sync server.
// These routes use the sync key but sit outside the sync protocol: a reminder
// belongs to one device's push subscription and never syncs.

import { isReminderTime } from '../domain/reminders';
import { isValidTimeZone } from '../domain/time';

export const REMINDERS_API_PATH = 'api/reminders/v1/';

export type ReminderErrorCode = 'reminder-not-found' | 'push-failed';

export interface PushTarget {
  /** The push service's address for this device. Holding it is what allows sending, so treat it as a secret. */
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface SaveReminderRequest extends PushTarget {
  /** "HH:MM" by the learner's clock. */
  time: string;
  /** Used until the server has synced preferences, which hold the learner's timezone. */
  timezone: string;
  /** Where the notification opens the app. */
  appUrl: string;
}

export interface ReminderState {
  time: string;
  lastSentAt: number | null;
  /** Why the latest attempt failed, or null if it worked. */
  lastError: string | null;
}

export interface ReminderStatusResponse {
  app: 'recall-reminders';
  /** The server's public push key, base64url. Browsers tie a subscription to it. */
  publicKey: string;
  /** null when this server has no reminder for the device. */
  reminder: ReminderState | null;
}

/**
 * The push services browsers use. The server sends only to these, so a request
 * can't make it call some other address on the home network.
 */
const PUSH_HOSTS = [
  /\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];

export function isPushEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.port === '' && !url.username && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

function isWebUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** Unpadded base64url of an exact byte length. */
function isKey(value: unknown, bytes: number): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) && value.length === Math.ceil((bytes * 4) / 3);
}

type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

export function validateSaveReminder(raw: unknown): Checked<SaveReminderRequest> {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (!isPushEndpoint(r.endpoint)) return { ok: false, reason: "That isn't an address from a push service Recall knows." };
  if (!isKey(r.p256dh, 65) || !isKey(r.auth, 16)) return { ok: false, reason: 'The push subscription keys are malformed.' };
  if (!isReminderTime(r.time)) return { ok: false, reason: 'Expected a time as HH:MM.' };
  if (typeof r.timezone !== 'string' || !isValidTimeZone(r.timezone)) return { ok: false, reason: 'Expected an IANA timezone.' };
  if (!isWebUrl(r.appUrl)) return { ok: false, reason: "Expected the app's address." };
  const { endpoint, p256dh, auth, time, timezone, appUrl } = r as unknown as SaveReminderRequest;
  return { ok: true, value: { endpoint, p256dh, auth, time, timezone, appUrl } };
}

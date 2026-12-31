// This browser's side of reminders: whether it can show them, its push
// subscription, and the count on the app's icon.

import { createReminderClient } from './client';
import type { PushTarget } from './protocol';

export type ReminderSupport =
  | 'ready'
  /** iPhone and iPad allow notifications only for apps on the Home Screen. */
  | 'needs-home-screen'
  | 'insecure'
  | 'unsupported';

export function reminderSupport(): ReminderSupport {
  if (!window.isSecureContext) return 'insecure';
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) return 'ready';
  // iPadOS reports itself as a Mac, but no Mac has a touchscreen.
  const iOS =
    /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const installed = window.matchMedia('(display-mode: standalone)').matches;
  return iOS && !installed ? 'needs-home-screen' : 'unsupported';
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (reminderSupport() !== 'ready') return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

function toBase64Url(bytes: ArrayBuffer | null): string {
  if (!bytes) return '';
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

/** Subscribe to the server's key, replacing a subscription made for another server. Needs notification permission. */
export async function subscribe(publicKey: string): Promise<PushTarget> {
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && toBase64Url(subscription.options.applicationServerKey) !== publicKey) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: fromBase64Url(publicKey),
  });
  return {
    endpoint: subscription.endpoint,
    p256dh: toBase64Url(subscription.getKey('p256dh')),
    auth: toBase64Url(subscription.getKey('auth')),
  };
}

/** Shown when neither half of turning off worked, so a reminder could still arrive. */
export const STILL_ON_WARNING =
  'Reminders couldn’t be turned off, so they may keep coming. To stop them, turn off notifications for Recall in this device’s settings.';

/** Don't hold up disconnecting or deleting for long when the server is out of reach. */
const TURN_OFF_TIMEOUT_MS = 5_000;

/**
 * Turn off this device's reminders in both places: the server forgets the
 * device, and the browser ends its subscription. Either is enough, because the
 * push service refuses messages for an ended subscription and the server then
 * drops the device. Returns false if both failed and reminders may continue.
 */
export async function turnOffReminders(server: { url: string; key: string } | null): Promise<boolean> {
  if (reminderSupport() !== 'ready') return true;
  let subscription: PushSubscription | null;
  try {
    subscription = await currentSubscription();
  } catch {
    return false;
  }
  if (!subscription) return true;
  const { endpoint } = subscription;
  const [removed, ended] = await Promise.all([
    server
      ? createReminderClient({ ...server, timeoutMs: TURN_OFF_TIMEOUT_MS })
          .remove(endpoint)
          .then(
            () => true,
            () => false,
          )
      : false,
    subscription.unsubscribe().catch(() => false),
  ]);
  try {
    await navigator.clearAppBadge?.();
  } catch {
    // Only the count on the icon; opening Recall again corrects it.
  }
  return removed || ended;
}

/** Show the due count on the app's icon, on devices that have reminders turned on. */
export async function updateBadge(dueCount: number): Promise<void> {
  try {
    if (!('setAppBadge' in navigator) || !(await currentSubscription())) return;
    if (dueCount > 0) await navigator.setAppBadge(dueCount);
    else await navigator.clearAppBadge();
  } catch {
    // The badge is a convenience; the app shows the same count.
  }
}

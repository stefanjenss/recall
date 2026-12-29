// This browser's side of reminders: whether it can show them, its push
// subscription, and the count on the app's icon.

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

/**
 * Stop this browser's reminders. The push service then refuses the server's
 * next message, and the server forgets the device, so this is enough even
 * when the server can't be reached.
 */
export async function unsubscribe(): Promise<void> {
  try {
    await (await currentSubscription())?.unsubscribe();
    await navigator.clearAppBadge?.();
  } catch {
    // Nothing was subscribed, or the browser already dropped it.
  }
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

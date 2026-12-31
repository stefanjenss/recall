// Daily review reminders: when one is owed and what it says. Pure, and shared
// by the sync server (which sends them) and the app (which shows the setting).

import { isDue, type CardWithSchedule } from './queue';
import { dayKey } from './time';

export const DEFAULT_REMINDER_TIME = '09:00';

/**
 * How long after the chosen time a reminder may still go out. Covers a server
 * that was restarting, a push service that was down, and cards that come due
 * a little after the chosen time.
 */
export const REMINDER_WINDOW_MINUTES = 180;

/** "HH:MM", 24-hour. */
export function isReminderTime(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function minutesOf(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

/** Minutes since local midnight, by the wall clock in `timeZone`. */
export function minuteOfDay(ts: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(ts);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

export interface ReminderDays {
  /** The latest local day a daily reminder went out. Rescheduling never clears it. */
  sentDay: string | null;
  /** The latest local day set aside without sending: refused, or its time had passed when the reminder was saved. */
  handledDay: string | null;
}

/** True from the chosen time until the window closes or the day ends, unless today is already dealt with. */
export function isReminderOpen(time: string, days: ReminderDays, now: number, timeZone: string): boolean {
  const today = dayKey(now, timeZone);
  // `>=`: after a move west, the day of the last reminder can still be "tomorrow".
  if (days.handledDay === today || (days.sentDay !== null && days.sentDay >= today)) return false;
  const late = minuteOfDay(now, timeZone) - minutesOf(time);
  return late >= 0 && late < REMINDER_WINDOW_MINUTES;
}

/**
 * The day to treat as already handled when a reminder is saved: today if the
 * chosen time has passed, so that saving never sends one on the spot.
 */
export function handledDayOnSave(time: string, now: number, timeZone: string): string | null {
  return minuteOfDay(now, timeZone) >= minutesOf(time) ? dayKey(now, timeZone) : null;
}

export interface DueCounts {
  now: number;
  /** Not due yet, but due before the local day ends. */
  laterToday: number;
}

export function countDue(items: Iterable<CardWithSchedule>, now: number, timeZone: string): DueCounts {
  const today = dayKey(now, timeZone);
  const counts: DueCounts = { now: 0, laterToday: 0 };
  for (const { card, schedule } of items) {
    if (isDue(card, schedule, now)) counts.now += 1;
    else if (isDue(card, schedule, schedule.dueAt) && dayKey(schedule.dueAt, timeZone) === today) counts.laterToday += 1;
  }
  return counts;
}

/** Counts only: a notification can show on a locked screen, so it never carries card text. */
export function reminderText(due: DueCounts): { title: string; body: string } {
  const later = due.laterToday > 0 ? `, and ${due.laterToday.toLocaleString('en-US')} more later today` : '';
  return {
    title: 'Time to review',
    body: `${due.now.toLocaleString('en-US')} ${due.now === 1 ? 'card is' : 'cards are'} due now${later}.`,
  };
}

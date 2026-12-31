import { describe, expect, it } from 'vitest';
import {
  countDue,
  handledDayOnSave,
  isReminderOpen,
  isReminderTime,
  minuteOfDay,
  reminderText,
} from '../../src/domain/reminders';
import type { CardWithSchedule } from '../../src/domain/queue';
import { isPushEndpoint } from '../../src/reminders/protocol';

const TZ = 'America/Chicago';
/** 2026-12-29 at this hour in Chicago (UTC-6). */
const at = (hour: number, minute = 0) => Date.UTC(2026, 11, 29, hour + 6, minute);

const item = (dueAt: number, over: { paused?: boolean; deletedAt?: number } = {}) =>
  ({ card: { deletedAt: over.deletedAt ?? null }, schedule: { dueAt, paused: over.paused ?? false } }) as CardWithSchedule;

const handled = (day: string | null) => ({ sentDay: null, handledDay: day });
const sent = (day: string) => ({ sentDay: day, handledDay: null });

describe('when a reminder is owed', () => {
  it('opens at the chosen local time and closes three hours later', () => {
    expect(isReminderOpen('09:00', handled(null), at(8, 59), TZ)).toBe(false);
    expect(isReminderOpen('09:00', handled(null), at(9), TZ)).toBe(true);
    expect(isReminderOpen('09:00', handled(null), at(11, 59), TZ)).toBe(true);
    expect(isReminderOpen('09:00', handled(null), at(12), TZ)).toBe(false);
  });

  it('comes once per local day', () => {
    expect(isReminderOpen('09:00', handled('2026-12-29'), at(9, 30), TZ)).toBe(false);
    expect(isReminderOpen('09:00', handled('2026-12-28'), at(9, 30), TZ)).toBe(true);
    // 11 PM in Chicago is already the 30th in UTC; the local day is what counts.
    expect(isReminderOpen('22:30', handled('2026-12-29'), at(23), TZ)).toBe(false);
  });

  it('stays closed on a day that had one, even after the timezone moves back a day', () => {
    expect(isReminderOpen('11:00', sent('2026-12-29'), at(11), TZ)).toBe(false);
    expect(isReminderOpen('11:00', sent('2026-12-30'), at(11), TZ)).toBe(false);
    expect(isReminderOpen('11:00', sent('2026-12-28'), at(11), TZ)).toBe(true);
  });

  it('never opens on the spot when a time that has passed is saved', () => {
    expect(handledDayOnSave('09:00', at(10), TZ)).toBe('2026-12-29');
    expect(handledDayOnSave('09:00', at(8), TZ)).toBeNull();
  });

  it('still opens on the day the clocks skip the chosen time', () => {
    // Chicago goes from 1:59 to 3:00 on 2026-03-08.
    const three = Date.UTC(2026, 2, 8, 8, 0);
    expect(minuteOfDay(three, TZ)).toBe(180);
    expect(isReminderOpen('02:30', handled('2026-03-07'), three, TZ)).toBe(true);
  });

  it('accepts only 24-hour times', () => {
    expect(['00:00', '23:59'].every(isReminderTime)).toBe(true);
    expect(['24:00', '9:00', '09:60', '', null].some(isReminderTime)).toBe(false);
  });
});

describe('what a reminder says', () => {
  it('counts cards due now and later today, leaving out paused and deleted ones', () => {
    const items = [
      item(at(8)),
      item(at(9)),
      item(at(20)),
      item(at(24)), // tomorrow
      item(at(8), { paused: true }),
      item(at(20), { paused: true }),
      item(at(8), { deletedAt: 1 }),
    ];
    expect(countDue(items, at(9), TZ)).toEqual({ now: 2, laterToday: 1 });
  });

  it('gives the counts in plain words', () => {
    expect(reminderText({ now: 1, laterToday: 0 }).body).toBe('1 card is due now.');
    expect(reminderText({ now: 12, laterToday: 3 }).body).toBe('12 cards are due now, and 3 more later today.');
  });
});

it('sends only to known push services over https', () => {
  expect(isPushEndpoint('https://web.push.apple.com/abc')).toBe(true);
  expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
  for (const bad of [
    'http://web.push.apple.com/abc',
    'https://web.push.apple.com:8443/abc',
    'https://192.168.1.1/',
    'https://push.apple.com.evil.test/',
    'https://evilpush.apple.com.test/',
    null,
  ])
    expect(isPushEndpoint(bad), String(bad)).toBe(false);
});

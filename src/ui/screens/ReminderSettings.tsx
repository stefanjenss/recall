import { useCallback, useEffect, useMemo, useState } from 'react';
import { useFlash } from '../../app/flash';
import { useSync } from '../../app/sync';
import { useWorkspace } from '../../app/workspace';
import { DEFAULT_REMINDER_TIME, isReminderTime } from '../../domain/reminders';
import { isDue } from '../../domain/queue';
import { formatDateTime } from '../../domain/time';
import { useOffline } from '../../offline/register';
import { createReminderClient, ReminderError, type ReminderClient } from '../../reminders/client';
import { currentSubscription, reminderSupport, subscribe, unsubscribe, updateBadge } from '../../reminders/device';
import type { ReminderStatusResponse } from '../../reminders/protocol';
import { Notice } from '../components/common';

type Loaded =
  | { state: 'checking' }
  | { state: 'unreachable'; message: string }
  | { state: 'ready'; client: ReminderClient; endpoint: string | null; server: ReminderStatusResponse };

const describe = (err: unknown) =>
  err instanceof ReminderError ? err.message : `Something went wrong: ${err instanceof Error ? err.message : String(err)}`;

/** "9:00 AM" from "09:00", in the device's own style. */
function formatTime(time: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
    new Date(`2026-01-01T${time}:00Z`),
  );
}

export function ReminderSettings() {
  const sync = useSync();
  const offline = useOffline();
  const support = useMemo(() => reminderSupport(), []);
  return (
    <section className="section settings__group" id="reminders" aria-labelledby="reminders-title">
      <h2 id="reminders-title" className="section__title">
        Review reminders
      </h2>
      <div className="prose">
        <p>
          One notification a day, at a time you choose, and only when cards are due. It says how many, never what’s on them. Your
          sync server sends it, so it arrives even when Recall is closed. It travels encrypted through the notification service of
          Apple or your browser’s maker.
        </p>
        {support === 'needs-home-screen' ? (
          <p>
            <strong>Add Recall to your Home Screen first.</strong> iPhone and iPad allow notifications only from there. In Safari,
            choose Share → Add to Home Screen, then open Recall from its icon and come back to this page.
          </p>
        ) : support === 'insecure' ? (
          <p>
            <strong>Not available here.</strong> Notifications need Recall’s https:// address.
          </p>
        ) : support === 'unsupported' || offline.status === 'disabled' || offline.status === 'error' ? (
          <p>
            <strong>Not available here.</strong> This copy of Recall can’t receive notifications in this browser.
          </p>
        ) : !sync.status ? (
          <p>
            <strong>Connect to your sync server first.</strong> Do that under Sync between devices, above.
          </p>
        ) : null}
      </div>
      {support === 'ready' && sync.status && offline.status === 'ready' ? <Reminder key={sync.status.serverId} /> : null}
    </section>
  );
}

function Reminder() {
  const ws = useWorkspace();
  const { repo } = ws;
  const { show } = useFlash();
  const [loaded, setLoaded] = useState<Loaded>({ state: 'checking' });
  const [time, setTime] = useState(DEFAULT_REMINDER_TIME);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const tz = ws.preferences.timezone;

  const load = useCallback(async () => {
    setLoaded({ state: 'checking' });
    try {
      const config = await repo.getSyncConfig();
      if (!config) return;
      const client = createReminderClient({ url: config.url, key: config.key });
      const endpoint = (await currentSubscription())?.endpoint ?? null;
      const server = await client.status(endpoint);
      setLoaded({ state: 'ready', client, endpoint, server });
      if (server.reminder) setTime(server.reminder.time);
    } catch (err) {
      setLoaded({ state: 'unreachable', message: describe(err) });
    }
  }, [repo]);

  useEffect(() => void load(), [load]);

  if (loaded.state === 'checking') return <p role="status">Checking your sync server…</p>;
  if (loaded.state === 'unreachable') {
    return (
      <>
        <p role="status">
          <strong>Can’t check right now.</strong> {loaded.message} Reminders already turned on keep coming.
        </p>
        <div className="button-row">
          <button type="button" className="button button--secondary" onClick={() => void load()}>
            Check again
          </button>
        </div>
      </>
    );
  }

  const { client, endpoint, server } = loaded;
  const reminder = endpoint ? server.reminder : null;
  const dueCount = ws.activeCards.filter((card) => {
    const schedule = ws.schedules.get(card.id);
    return schedule && isDue(card, schedule, ws.now);
  }).length;

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (err) {
      setProblem(describe(err));
    } finally {
      setBusy(false);
    }
  }

  const save = (message: string) =>
    act(async () => {
      // Ask first: Safari shows the prompt only in direct response to the tap.
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        throw new ReminderError(
          permission === 'denied'
            ? 'Notifications are blocked for Recall. On iPhone, allow them in Settings → Notifications → Recall. In a computer’s browser, use the site settings next to the address.'
            : 'Reminders need permission to show notifications. Try again and choose Allow.',
        );
      }
      const target = await subscribe(server.publicKey);
      const next = await client.save({ ...target, time, timezone: tz, appUrl: new URL('./', window.location.href).href });
      setLoaded({ state: 'ready', client, endpoint: target.endpoint, server: next });
      void updateBadge(dueCount);
      show(message);
    });

  return (
    <>
      <p role="status">
        {reminder ? (
          <>
            <strong>On for this device.</strong> Every day at {formatTime(reminder.time)} ({tz.replace(/_/g, ' ')} time), if cards
            are due.
            {reminder.lastSentAt ? ` Last sent ${formatDateTime(reminder.lastSentAt, tz)}.` : ''}
          </>
        ) : (
          <>
            <strong>Off for this device.</strong>
          </>
        )}
      </p>
      {reminder?.lastError ? (
        <Notice tone="warn" title="The last notification didn’t go out" live={false}>
          <p>{reminder.lastError}</p>
        </Notice>
      ) : null}
      <div className="field">
        <label htmlFor="reminder-time" className="field__label">
          Remind me at
        </label>
        <input id="reminder-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
      </div>
      <div className="button-row">
        {reminder ? (
          <>
            {time !== reminder.time ? (
              <button
                type="button"
                className="button button--primary"
                disabled={busy || !isReminderTime(time)}
                onClick={() => void save(`Reminders now come at ${formatTime(time)}.`)}
              >
                Save new time
              </button>
            ) : null}
            <button
              type="button"
              className="button button--secondary"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  try {
                    const next = await client.test(endpoint!);
                    setLoaded({ state: 'ready', client, endpoint, server: next });
                    show('Test sent. It should appear within a few seconds.');
                  } catch (err) {
                    await load();
                    throw err;
                  }
                })
              }
            >
              Send a test
            </button>
            <button
              type="button"
              className="button button--secondary"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  // Either half is enough: without a subscription, the push service turns the server away.
                  const removed = await client.remove(endpoint!).catch((err: unknown) => err);
                  await unsubscribe();
                  if (removed instanceof Error && (await currentSubscription())) throw removed;
                  setLoaded({ state: 'ready', client, endpoint: null, server: { ...server, reminder: null } });
                  show('Reminders are off for this device.', 'info');
                })
              }
            >
              Turn off
            </button>
          </>
        ) : (
          <button
            type="button"
            className="button button--primary"
            disabled={busy || !isReminderTime(time)}
            onClick={() =>
              void save(`Reminders are on, every day at ${formatTime(time)}. Send a test to check that they arrive.`)
            }
          >
            Turn on reminders
          </button>
        )}
      </div>
      {problem ? (
        <Notice tone="error" title="That didn’t work" onDismiss={() => setProblem(null)}>
          <p>{problem}</p>
        </Notice>
      ) : null}
    </>
  );
}

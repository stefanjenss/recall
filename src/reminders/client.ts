// Browser client for the sync server's reminder routes.

import type { ErrorBody } from '../sync/protocol';
import { REMINDERS_API_PATH, type ReminderStatusResponse, type SaveReminderRequest } from './protocol';

const TIMEOUT_MS = 20_000;

export class ReminderError extends Error {}

export interface ReminderClient {
  status(endpoint: string | null): Promise<ReminderStatusResponse>;
  save(request: SaveReminderRequest): Promise<ReminderStatusResponse>;
  /** Send a notification to this device now. */
  test(endpoint: string): Promise<ReminderStatusResponse>;
  remove(endpoint: string): Promise<ReminderStatusResponse>;
}

export function createReminderClient(opts: {
  url: string;
  key: string;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}): ReminderClient {
  const doFetch = opts.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const base = new URL(REMINDERS_API_PATH, opts.url);

  async function call(path: string, body: unknown): Promise<ReminderStatusResponse> {
    let response: Response;
    try {
      response = await doFetch(new URL(path, base).toString(), {
        method: 'POST',
        headers: { Authorization: `Bearer ${opts.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal:
          typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
            ? AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS)
            : undefined,
        cache: 'no-store',
        credentials: 'omit',
      });
    } catch {
      throw new ReminderError(`Couldn’t reach your sync server at ${new URL(opts.url).host}.`);
    }
    const parsed = (await response.json().catch(() => null)) as (Partial<ErrorBody> & Partial<ReminderStatusResponse>) | null;
    if (response.status === 401) throw new ReminderError('Your sync server rejected the sync key.');
    if (response.ok ? parsed?.app !== 'recall-reminders' : (parsed?.error as string | undefined) === 'not-found') {
      throw new ReminderError('Your sync server doesn’t offer reminders yet. Update it to this version of Recall.');
    }
    if (!response.ok) throw new ReminderError(parsed?.message ?? `Your sync server answered with HTTP ${response.status}.`);
    return parsed as ReminderStatusResponse;
  }

  return {
    status: (endpoint) => call('status', { endpoint }),
    save: (request) => call('save', request),
    test: (endpoint) => call('test', { endpoint }),
    remove: (endpoint) => call('remove', { endpoint }),
  };
}

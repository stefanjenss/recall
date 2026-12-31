// Review reminders on the server: the encryption, the API, and the daily timer,
// with a stand-in for the push service that decrypts what it receives.

import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CardContent } from '../../src/domain/types';
import { createReminderClient } from '../../src/reminders/client';
import type { SaveReminderRequest } from '../../src/reminders/protocol';
import { createRepository, type Repository } from '../../src/storage/repository';
import { connectDevice, probeServer, runSync } from '../../src/sync/engine';
import { createHandler } from '../../server/handler';
import { encryptPayload } from '../../server/push';
import { createReminderService, type ReminderService } from '../../server/reminders';
import { openServerStore, type ServerStore } from '../../server/store';

const KEY = 'test-sync-key-0123456789';
const URL_BASE = 'https://recall.test/';
const TZ = 'America/Chicago';
const MIN = 60_000;
/** 8:00 AM in Chicago. */
const EIGHT = Date.UTC(2026, 11, 29, 14, 0);
const ENDPOINT = 'https://web.push.apple.com/device-1';

const phone = createECDH('prime256v1');
phone.generateKeys();
const AUTH = Buffer.alloc(16, 7);

const request: SaveReminderRequest = {
  endpoint: ENDPOINT,
  p256dh: phone.getPublicKey().toString('base64url'),
  auth: AUTH.toString('base64url'),
  time: '09:00',
  timezone: TZ,
  appUrl: URL_BASE,
};

/** What a browser does with a push body (RFC 8291). */
function decrypt(body: Buffer): Record<string, unknown> {
  const salt = body.subarray(0, 16);
  const theirs = body.subarray(21, 86);
  const sealed = body.subarray(86);
  const derive = (ikm: Uint8Array, s: Uint8Array, info: Uint8Array | string, n: number) =>
    Buffer.from(hkdfSync('sha256', ikm, s, info, n));
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), phone.getPublicKey(), theirs]);
  const ikm = derive(phone.computeSecret(theirs), AUTH, info, 32);
  const key = derive(ikm, salt, 'Content-Encoding: aes128gcm\0', 16);
  const decipher = createDecipheriv('aes-128-gcm', key, derive(ikm, salt, 'Content-Encoding: nonce\0', 12));
  decipher.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return JSON.parse(plain.subarray(0, -1).toString('utf8'));
}

let dir: string;
let store: ServerStore;
let service: ReminderService;
let handle: (r: Request) => Promise<Response>;
let now = EIGHT;
let answer: () => Response;
let pushes: Array<{ url: string; headers: Headers; message: Record<string, unknown> }>;
const repos: Repository[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'recall-reminders-'));
  store = openServerStore(join(dir, 'sync.sqlite'));
  now = EIGHT;
  answer = () => new Response(null, { status: 201 });
  pushes = [];
  service = createReminderService(store, {
    contact: 'mailto:recall@example.com',
    now: () => now,
    fetch: async (url, init) => {
      const r = new Request(url as URL, init);
      pushes.push({ url: r.url, headers: r.headers, message: decrypt(Buffer.from(await r.arrayBuffer())) });
      return answer();
    },
  });
  handle = createHandler({ store, syncKey: KEY, staticDir: null, backupDir: dir, reminders: service, now: () => now });
});

afterEach(async () => {
  await Promise.all(repos.splice(0).map((r) => r.close()));
  store.close();
  await rm(dir, { recursive: true, force: true });
});

const fetchImpl = (input: string, init?: RequestInit) => handle(new Request(input, init));
const client = (key = KEY) => createReminderClient({ url: URL_BASE, key, fetch: fetchImpl });

const content = (question: string): CardContent => ({
  topic: 'SQL',
  question,
  answer: 'An answer',
  kind: 'recall',
  source: null,
  choices: null,
});

/** A connected device with `count` cards due from `dueAt`. */
async function deviceWithCards(count: number, dueAt = now) {
  const repo = createRepository(`recall-reminders-${Math.random()}`);
  repos.push(repo);
  await repo.addCards(
    Array.from({ length: count }, (_, i) => content(`Question ${i}`)),
    dueAt,
  );
  const info = await probeServer(URL_BASE, KEY, fetchImpl);
  await connectDevice(repo, { url: URL_BASE, key: KEY, info, mode: 'upload', fetch: fetchImpl, now: () => now });
  return repo;
}

it('encrypts exactly as in the worked example of RFC 8291, section 5', () => {
  const body = encryptPayload(
    'When I grow up, I want to be a watermelon',
    {
      endpoint: ENDPOINT,
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    },
    {
      salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
      privateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
    },
  );
  expect(body.toString('base64url')).toBe(
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  );
});

describe('the daily reminder', () => {
  it('goes out once, at the chosen time, with counts only', async () => {
    await deviceWithCards(3);
    await client().save(request);
    await service.tick();
    expect(pushes).toHaveLength(0);

    now = EIGHT + 60 * MIN;
    await service.tick();
    await service.tick();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.url).toBe(ENDPOINT);
    expect(pushes[0]!.message).toEqual({
      web_push: 8030,
      notification: {
        title: 'Time to review',
        body: '3 cards are due now.',
        navigate: 'https://recall.test/#/',
        tag: 'recall-reminder',
        lang: 'en-US',
      },
      app_badge: 3,
    });
    expect((await client().status(ENDPOINT)).reminder).toEqual({ time: '09:00', lastSentAt: now, lastError: null });

    now += 24 * 60 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(2);
  });

  it('signs each request with the key the browser subscribed to', async () => {
    await deviceWithCards(1);
    const { publicKey } = await client().save(request);
    now = EIGHT + 60 * MIN;
    await service.tick();
    const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec(pushes[0]!.headers.get('authorization')!)!;
    expect(key).toBe(publicKey);
    const [header, claims, signature] = token!.split('.') as [string, string, string];
    const point = Buffer.from(publicKey, 'base64url');
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    };
    const valid = verify(
      'sha256',
      Buffer.from(`${header}.${claims}`),
      { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    );
    expect(valid).toBe(true);
    const parsed = JSON.parse(Buffer.from(claims, 'base64url').toString());
    expect(parsed).toMatchObject({ aud: 'https://web.push.apple.com', sub: 'mailto:recall@example.com' });
    expect(parsed.exp * 1000 - now).toBeLessThanOrEqual(24 * 60 * MIN);
  });

  it('stays quiet when nothing is due, and waits for cards due soon after', async () => {
    await deviceWithCards(2, EIGHT + 90 * MIN);
    await client().save(request);
    now = EIGHT + 60 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(0);
    now = EIGHT + 90 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(1);
  });

  it('knows about reviews done on any synced device', async () => {
    const repo = await deviceWithCards(1);
    await client().save(request);
    const started = await repo.startSession({ topics: null, size: 5, now });
    if (started.status !== 'started') throw new Error(started.status);
    const attempt = started.state.session.attempt!;
    await repo.reveal(started.state.session.id, attempt.id, { response: '', confidence: null }, now);
    await repo.commitReview(started.state.session.id, attempt.id, 3, now);
    await runSync(repo, { fetch: fetchImpl, now: () => now });
    now = EIGHT + 60 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(0);
  });

  it('follows the timezone in synced preferences', async () => {
    const repo = await deviceWithCards(1);
    await client().save(request);
    await repo.savePreferences({ ...(await repo.loadWorkspace()).preferences, timezone: 'America/New_York' }, now);
    await runSync(repo, { fetch: fetchImpl, now: () => now });
    // 8:00 in Chicago is 9:00 in New York.
    await service.tick();
    expect(pushes).toHaveLength(1);
  });

  it('sends no second reminder the same day when the time changes after one went out', async () => {
    await deviceWithCards(3);
    await client().save(request);
    now = EIGHT + 60 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(1);

    now += 5 * MIN;
    await client().save({ ...request, time: '11:00' });
    now = EIGHT + 180 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(1);

    now += 24 * 60 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(2);
  });

  it('still sends at a later time chosen the same day when none has gone out, whatever tests were sent', async () => {
    await deviceWithCards(1);
    now = EIGHT + 120 * MIN;
    await client().save(request); // 9:00 has passed
    await client().test(ENDPOINT);
    await client().save({ ...request, time: '11:00' });
    now = EIGHT + 180 * MIN;
    await service.tick();
    expect(pushes.map((p) => (p.message.notification as { title: string }).title)).toEqual([
      'Reminders are working',
      'Time to review',
    ]);
  });

  it('skips a device that turns off while another is being sent to', async () => {
    await deviceWithCards(1);
    const second = 'https://web.push.apple.com/device-2';
    await client().save(request);
    await client().save({ ...request, endpoint: second });
    now = EIGHT + 60 * MIN;
    answer = () => {
      service.remove(second);
      return new Response(null, { status: 201 });
    };
    await service.tick();
    expect(pushes.map((p) => p.url)).toEqual([ENDPOINT]);
  });

  it('retries an outage after five minutes and shows the reason meanwhile', async () => {
    await deviceWithCards(1);
    await client().save(request);
    now = EIGHT + 60 * MIN;
    answer = () => new Response('{"reason":"ServiceUnavailable"}', { status: 503 });
    await service.tick();
    await service.tick();
    expect(pushes).toHaveLength(1);
    expect((await client().status(ENDPOINT)).reminder!.lastError).toContain('ServiceUnavailable');
    answer = () => new Response(null, { status: 201 });
    now += 5 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(2);
    expect((await client().status(ENDPOINT)).reminder!.lastError).toBeNull();
  });

  it('gives up for the day when the push service refuses the message', async () => {
    await deviceWithCards(1);
    await client().save(request);
    now = EIGHT + 60 * MIN;
    answer = () => new Response('{"reason":"BadJwtToken"}', { status: 403 });
    await service.tick();
    now += 10 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(1);
  });

  it('forgets a device that unsubscribed', async () => {
    await deviceWithCards(1);
    await client().save(request);
    now = EIGHT + 60 * MIN;
    answer = () => new Response(null, { status: 410 });
    await service.tick();
    expect((await client().status(ENDPOINT)).reminder).toBeNull();
  });

  it('skips a device with a malformed key and still reaches the others', async () => {
    await deviceWithCards(1);
    await client().save({ ...request, endpoint: 'https://web.push.apple.com/a-broken', p256dh: 'A'.repeat(87) });
    await client().save(request);
    now = EIGHT + 60 * MIN;
    await service.tick();
    expect(pushes.map((p) => p.url)).toEqual([ENDPOINT]);
  });
});

describe('the reminder API', () => {
  it('needs the sync key', async () => {
    await expect(client('wrong-key-wrong-key').status(null)).rejects.toThrow('rejected the sync key');
  });

  it('sends a test on request, whatever is due', async () => {
    await client().save(request);
    await client().test(ENDPOINT);
    expect(pushes[0]!.message).toMatchObject({ notification: { title: 'Reminders are working' }, app_badge: 0 });
    // A test doesn't use up the day's reminder.
    await deviceWithCards(1);
    now = EIGHT + 60 * MIN;
    await service.tick();
    expect(pushes).toHaveLength(2);
  });

  it('explains a failed test, and a device it no longer knows', async () => {
    await client().save(request);
    answer = () => new Response('{"reason":"BadJwtToken"}', { status: 403 });
    await expect(client().test(ENDPOINT)).rejects.toThrow('BadJwtToken');
    await client().remove(ENDPOINT);
    await expect(client().test(ENDPOINT)).rejects.toThrow('Turn them on again');
  });

  it('refuses addresses that are not push services, and bad times', async () => {
    await expect(client().save({ ...request, endpoint: 'https://192.168.1.1/admin' })).rejects.toThrow('push service');
    await expect(client().save({ ...request, time: '25:00' })).rejects.toThrow('HH:MM');
    await expect(client().save({ ...request, auth: 'short' })).rejects.toThrow('malformed');
  });

  it('says so when the server predates reminders', async () => {
    handle = createHandler({ store, syncKey: KEY, staticDir: null, backupDir: dir });
    await expect(client().status(null)).rejects.toThrow('Update it');
  });

  it('keeps reminders and the push key through a restart and a data reset, and at the same schema version', async () => {
    const { publicKey } = await client().save(request);
    store.reset();
    store.close();
    store = openServerStore(join(dir, 'sync.sqlite'));
    const again = createReminderService(store, { contact: 'mailto:recall@example.com' });
    expect(again.status(ENDPOINT)).toMatchObject({ publicKey, reminder: { time: '09:00' } });
    // A rollback to the previous server must still be able to open the database.
    const db = new DatabaseSync(join(dir, 'sync.sqlite'));
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
    db.close();
  });
});

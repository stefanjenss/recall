// Sends Web Push messages: encrypts for one subscription (RFC 8291, aes128gcm)
// and signs the request with the server's key (VAPID, RFC 8292). Built on
// node:crypto; checked against the RFC's worked example in the tests.

import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type JsonWebKey,
} from 'node:crypto';
import type { PushTarget } from '../src/reminders/protocol';

const RECORD_SIZE = 4096;
/** Push services refuse tokens valid for more than a day, and Apple asks that they be reused for at least an hour. */
const TOKEN_LIFETIME_MS = 12 * 3_600_000;
const TOKEN_REUSE_MS = 6 * 3_600_000;
const TIMEOUT_MS = 15_000;

const b64 = (data: Uint8Array | string) => Buffer.from(data).toString('base64url');

/** A new signing key as a JWK string, for storage. */
export function createPushKey(): string {
  return JSON.stringify(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' }));
}

/** The uncompressed public point, base64url: what browsers take as `applicationServerKey`. */
export function publicKeyOf(pushKey: string): string {
  const jwk = JSON.parse(pushKey) as JsonWebKey;
  return b64(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]));
}

/** `fixed` replaces the random values in tests only. */
export function encryptPayload(payload: string, target: PushTarget, fixed?: { salt: Buffer; privateKey: Buffer }): Buffer {
  const salt = fixed?.salt ?? randomBytes(16);
  const ecdh = createECDH('prime256v1');
  if (fixed) ecdh.setPrivateKey(fixed.privateKey);
  else ecdh.generateKeys();
  const ours = ecdh.getPublicKey();
  const theirs = Buffer.from(target.p256dh, 'base64url');
  const secret = ecdh.computeSecret(theirs);

  const derive = (ikm: Uint8Array, saltBytes: Uint8Array, info: Uint8Array, length: number) =>
    Buffer.from(hkdfSync('sha256', ikm, saltBytes, info, length));
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), theirs, ours]);
  const ikm = derive(secret, Buffer.from(target.auth, 'base64url'), keyInfo, 32);
  const key = derive(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = derive(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  // 0x02 marks the last (here, only) record.
  const body = Buffer.concat([
    cipher.update(payload, 'utf8'),
    cipher.update(Buffer.from([2])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(ours.length, 20);
  return Buffer.concat([header, ours, body]);
}

export type PushResult =
  | { status: 'sent' }
  /** The device unsubscribed, or removed the app. */
  | { status: 'gone' }
  /** `retry`: worth trying again soon. */
  | { status: 'failed'; retry: boolean; reason: string };

export type PushSender = (target: PushTarget, message: unknown, ttlSeconds: number) => Promise<PushResult>;

export function createPushSender(opts: {
  pushKey: string;
  /** A mailto: or https: contact that push services require in each request. */
  contact: string;
  fetch?: typeof fetch;
  now?: () => number;
}): PushSender {
  const now = opts.now ?? Date.now;
  const doFetch = opts.fetch ?? fetch;
  const privateKey = createPrivateKey({ key: JSON.parse(opts.pushKey) as JsonWebKey, format: 'jwk' });
  const publicKey = publicKeyOf(opts.pushKey);
  const tokens = new Map<string, { value: string; madeAt: number }>();

  function token(audience: string): string {
    const cached = tokens.get(audience);
    const at = now();
    if (cached && at - cached.madeAt < TOKEN_REUSE_MS) return cached.value;
    const claims = { aud: audience, exp: Math.floor((at + TOKEN_LIFETIME_MS) / 1000), sub: opts.contact };
    const unsigned = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64(JSON.stringify(claims))}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    const value = `${unsigned}.${b64(signature)}`;
    tokens.set(audience, { value, madeAt: at });
    return value;
  }

  return async (target, message, ttlSeconds) => {
    const url = new URL(target.endpoint);
    let body: Uint8Array<ArrayBuffer>;
    try {
      body = new Uint8Array(encryptPayload(JSON.stringify(message), target));
    } catch {
      return { status: 'failed', retry: false, reason: "The device's push key is malformed. Turn reminders off and on again." };
    }
    let response: Response;
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: {
          Authorization: `vapid t=${token(url.origin)}, k=${publicKey}`,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(ttlSeconds),
          Urgency: 'high',
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { status: 'failed', retry: true, reason: `The server couldn't reach ${url.hostname}.` };
    }
    const detail = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
    if (response.ok) return { status: 'sent' };
    if (response.status === 404 || response.status === 410) return { status: 'gone' };
    return {
      status: 'failed',
      retry: response.status === 429 || response.status >= 500,
      reason: `${url.hostname} answered with HTTP ${response.status}${detail ? `: ${detail}` : ''}.`,
    };
  };
}

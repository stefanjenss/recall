// Review reminders through the real sync server. Headless Chromium has no push
// service, so the browser's subscription is a stand-in, and pushes are handed
// to the real service worker through DevTools. What a real push service does
// with a message is covered up to its door by tests/server/reminders.test.ts.

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noHorizontalScroll } from './helpers';

const KEY = 'e2e-sync-key-0123456789abcdef';
const SERVER = 'dist-server/recall-server.mjs';

async function startRecall(port: number) {
  if (!existsSync(SERVER)) execSync('npm run build:server', { stdio: 'inherit' });
  const dataDir = await mkdtemp(join(tmpdir(), 'recall-e2e-reminders-'));
  const child: ChildProcess = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    env: {
      ...process.env,
      RECALL_PORT: String(port),
      RECALL_DATA_DIR: dataDir,
      RECALL_SYNC_KEY: KEY,
      RECALL_STATIC_DIR: 'dist',
    },
    stdio: 'pipe',
  });
  const url = `http://localhost:${port}/`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${url}api/health`)).ok) break;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

/** Stand in for the browser's push subscription; it survives reloads, as a real one does. */
async function fakePushService(page: Page) {
  await page.addInitScript(() => {
    const STORE = 'e2e-push-key';
    const make = () => {
      const key = localStorage.getItem(STORE);
      if (key === null) return null;
      const applicationServerKey = Uint8Array.from(JSON.parse(key) as number[]).buffer;
      return {
        endpoint: 'https://web.push.apple.com/e2e-device',
        options: { applicationServerKey, userVisibleOnly: true },
        getKey: (name: string) => new Uint8Array(name === 'auth' ? 16 : 65).fill(4).buffer,
        unsubscribe: async () => {
          if (localStorage.getItem('e2e-stuck')) throw new Error('unsubscribe failed');
          localStorage.removeItem(STORE);
          return true;
        },
      };
    };
    PushManager.prototype.getSubscription = async () => make() as unknown as PushSubscription | null;
    PushManager.prototype.subscribe = async (options) => {
      localStorage.setItem(STORE, JSON.stringify([...new Uint8Array(options!.applicationServerKey as ArrayBuffer)]));
      return make() as unknown as PushSubscription;
    };
    // The real permission prompt can't be shown headless; the test decides the answer.
    Notification.requestPermission = async () => (localStorage.getItem('e2e-deny') ? 'denied' : 'granted');
  });
}

/** Whether the server would still send to the stand-in device. */
async function serverHasReminder(url: string) {
  const response = await fetch(`${url}api/reminders/v1/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://web.push.apple.com/e2e-device' }),
  });
  return ((await response.json()) as { reminder: unknown }).reminder !== null;
}

async function connect(page: Page) {
  await page.getByLabel('Sync key').fill(KEY);
  await page.getByRole('button', { name: 'Check connection' }).click();
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('#reminders')).toContainText('Off for this device');
}

async function disconnect(page: Page) {
  await page.getByRole('button', { name: 'Disconnect this device…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.locator('#reminders')).toContainText('Connect to your sync server first');
}

async function expectNoAxeViolations(page: Page, label: string) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  const summary = results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  expect(summary, `axe violations on ${label}`).toEqual([]);
}

let recall: Awaited<ReturnType<typeof startRecall>> | null = null;
test.afterEach(async () => {
  await recall?.stop();
  recall = null;
});

test('reminders turn on, change time, survive a reload, and turn off', async ({ browser }, testInfo) => {
  const phone = testInfo.project.name === 'phone';
  recall = await startRecall(4600 + testInfo.workerIndex + (phone ? 40 : 0));
  const context = await browser.newContext({
    baseURL: recall.url,
    ...(phone ? { viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true } : {}),
  });
  const page = await context.newPage();
  await fakePushService(page);
  await page.goto('./#/settings');
  const section = page.locator('#reminders');
  await expect(section).toContainText('Connect to your sync server first');

  await connect(page);

  await page.evaluate(() => localStorage.setItem('e2e-deny', '1'));
  await section.getByRole('button', { name: 'Turn on reminders' }).click();
  await expect(section.getByRole('alert')).toContainText('Settings → Notifications → Recall');
  await page.evaluate(() => localStorage.removeItem('e2e-deny'));

  await section.getByLabel('Remind me at').fill('07:30');
  await section.getByRole('button', { name: 'Turn on reminders' }).click();
  await expect(section).toContainText('On for this device. Every day at 7:30 AM');
  await expectNoAxeViolations(page, 'reminders on');
  await noHorizontalScroll(page);

  await section.getByLabel('Remind me at').fill('20:15');
  await section.getByRole('button', { name: 'Save new time' }).click();
  await expect(section).toContainText('Every day at 8:15 PM');
  await page.reload();
  await expect(section).toContainText('Every day at 8:15 PM');

  await section.getByRole('button', { name: 'Turn off' }).click();
  await expect(section).toContainText('Off for this device');
  await page.reload();
  await expect(section).toContainText('Off for this device');

  // Leaving the sync server ends reminders too.
  await section.getByRole('button', { name: 'Turn on reminders' }).click();
  await expect(section).toContainText('On for this device');
  expect(await serverHasReminder(recall.url)).toBe(true);
  await disconnect(page);
  expect(await page.evaluate(() => localStorage.getItem('e2e-push-key'))).toBeNull();
  expect(await serverHasReminder(recall.url)).toBe(false);
  await context.close();
});

test('leaving stops reminders from either side, and says so when neither works', async ({ browser }, testInfo) => {
  const offset = { desktop: 0, phone: 40, tablet: 80 }[testInfo.project.name] ?? 0;
  recall = await startRecall(4720 + testInfo.workerIndex + offset);
  const { url } = recall;
  const context = await browser.newContext({ baseURL: url });
  const page = await context.newPage();
  await fakePushService(page);
  await page.goto('./#/settings');
  const section = page.locator('#reminders');
  const turnOn = async () => {
    await section.getByRole('button', { name: 'Turn on reminders' }).click();
    await expect(section).toContainText('On for this device');
  };
  const blockServer = () => page.route('**/api/reminders/v1/remove', (route) => route.abort());
  const warning = page.getByText(/Reminders couldn’t be turned off/);

  // The browser won't unsubscribe: the server forgetting the device is enough.
  await connect(page);
  await turnOn();
  await page.evaluate(() => localStorage.setItem('e2e-stuck', '1'));
  await disconnect(page);
  await expect(warning).toHaveCount(0);
  expect(await serverHasReminder(url)).toBe(false);

  // Neither works: turning off reports it and stays on, and disconnecting still goes ahead with a warning.
  await connect(page);
  await turnOn();
  await blockServer();
  await section.getByRole('button', { name: 'Turn off' }).click();
  await expect(section.getByRole('alert')).toContainText('Reminders couldn’t be turned off');
  await expect(section).toContainText('On for this device');
  await disconnect(page);
  await expect(warning).toBeVisible();

  // The server is out of reach: ending the subscription is enough, here while deleting everything.
  await page.evaluate(() => localStorage.removeItem('e2e-stuck'));
  await page.unroute('**/api/reminders/v1/remove');
  await page.reload();
  await page.getByLabel('Sync key').fill(KEY);
  await page.getByRole('button', { name: 'Check connection' }).click();
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(section).toContainText('On for this device');
  await blockServer();
  await page.locator('.settings__danger').getByRole('button').click();
  await page.getByRole('dialog').getByRole('textbox').fill('delete');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Delete/ })
    .click();
  await expect(page.getByText('All Recall data in this browser was deleted.')).toBeVisible();
  await expect(warning).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('e2e-push-key'))).toBeNull();
  await context.close();
});

test('Safari on iPhone is told to add Recall to the Home Screen first', async ({ browser }) => {
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  });
  const page = await context.newPage();
  await page.addInitScript(() => delete (window as { PushManager?: unknown }).PushManager);
  await page.goto('./#/settings');
  await expect(page.locator('#reminders')).toContainText('Add Recall to your Home Screen first');
  await context.close();
});

test('the service worker shows every push, even one it can’t read', async ({ page, context, baseURL }) => {
  await context.grantPermissions(['notifications'], { origin: new URL(baseURL!).origin });
  await page.goto('./');
  // `ready` can resolve while the worker is still activating, when DevTools drops messages for it.
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).active?.state)).toBe('activated');
  const cdp = await context.newCDPSession(page);
  const registrationId = await new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      const mine = registrations.find((r) => !r.isDeleted);
      if (mine) resolve(mine.registrationId);
    });
    void cdp.send('ServiceWorker.enable');
  });
  // Record what the worker asks the browser to show. The headless browser Playwright pins has no
  // notifications or badges behind these calls: the first never finishes, and the second crashes the tab.
  type Asked = { title: string; body?: string } | { badge: number };
  type Recording = { registration: ServiceWorkerRegistration; navigator: Navigator; asked: Asked[] };
  const worker = context.serviceWorkers()[0]!;
  await worker.evaluate(() => {
    const scope = self as unknown as Recording;
    scope.asked = [];
    scope.registration.showNotification = async (title, options) => void scope.asked.push({ title, body: options?.body });
    scope.navigator.setAppBadge = async (badge) => void scope.asked.push({ badge: badge ?? 0 });
  });
  const asked = () => worker.evaluate(() => (self as unknown as Recording).asked);
  const deliver = (data: string) =>
    cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(baseURL!).origin, registrationId, data });

  await deliver(
    JSON.stringify({ web_push: 8030, notification: { title: 'Time to review', body: '3 cards are due now.' }, app_badge: 3 }),
  );
  const readable = [{ title: 'Time to review', body: '3 cards are due now.' }, { badge: 3 }];
  await expect.poll(asked).toEqual(readable);
  await deliver('not json');
  await expect.poll(asked).toEqual([...readable, { title: 'Time to review', body: 'Open Recall to see what’s due.' }]);
});

import { readyWorker } from './panel-helpers.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import { DEV_MARKET_TEST_EXTENSION } from './marketplace-build.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';

test('panel refresh cost for empty and multi-task snapshots', async () => {
  test.setTimeout(60000);
  const profile = await mkdtemp(join(tmpdir(), 'agent-tabset-panel-cost-'));
  const extension = resolve(DEV_MARKET_TEST_EXTENSION);
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: testBrowserExecutable(),
    headless: true,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
    ],
  });
  try {
    verifyTestBrowser(context);
    const worker = await readyWorker(context);
    const extensionId = new URL(worker.url()).hostname;
    await worker.evaluate(`(() => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      globalThis.tabQueries = 0;
      chrome.tabs.query = async (...args) => {globalThis.tabQueries++; return query(...args);};
    })()`);
    const measurements: unknown[] = [];
    for (const count of [0, 8]) {
      const tasks = Array.from({ length: count }, (_, index) => ({
        id: crypto.randomUUID(),
        title: `Measured task ${index}`,
        owner: {
          connectionId: crypto.randomUUID(),
          client: { type: 'unknown' },
        },
        state: { status: 'PAUSED', reason: 'GATEWAY_DISCONNECTED' },
        createdAt: 1,
        updatedAt: 1,
      }));
      await worker.evaluate(
        `chrome.storage.local.set(${JSON.stringify({ tasks: { version: 2, tasks } })})`,
      );
      const panel = await context.newPage();
      await panel.addInitScript({
        content: `(() => {
        const connect = chrome.runtime.connect.bind(chrome.runtime);
        chrome.runtime.connect = (...args) => {
          const port = connect(...args); const add = port.onMessage.addListener.bind(port.onMessage);
          port.onMessage.addListener = listener => add(message => {if (!globalThis.dropNotifications) listener(message);});
          return port;
        };
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        globalThis.cost = {requests: 0, bytes: 0, mutations: 0, added: 0, removed: 0};
        chrome.runtime.sendMessage = async (...args) => {
          const result = await send(...args);
          if (args[0]?.method === 'panel.read' || args[0]?.method === 'panel.snapshot') {
            cost.requests++; cost.bytes += new TextEncoder().encode(JSON.stringify(result)).length;
          }
          return result;
        };
        new MutationObserver((records) => { for (const record of records) {
          cost.mutations++; cost.added += record.addedNodes.length; cost.removed += record.removedNodes.length;
        }}).observe(document, {subtree: true, childList: true, characterData: true, attributes: true});
      })()`,
      });
      await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
      await expect(panel.locator('article[id^="task-"]')).toHaveCount(count);
      // Let startup notifications/attention settle before measuring an idle window.
      await panel.evaluate(
        () => new Promise((resolve) => setTimeout(resolve, 1200)),
      );
      await panel.evaluate('Object.keys(cost).forEach(key => cost[key] = 0)');
      await worker.evaluate('globalThis.tabQueries = 0');
      await panel.evaluate(
        () => new Promise((resolve) => setTimeout(resolve, 5100)),
      );
      const metrics = await panel.evaluate<{
        requests: number;
        bytes: number;
        mutations: number;
        added: number;
        removed: number;
      }>('cost');
      expect(metrics.requests).toBe(0);
      expect(metrics.added).toBe(0);
      expect(metrics.removed).toBe(0);
      const tabQueries: unknown = await worker.evaluate(
        'globalThis.tabQueries',
      );
      expect(tabQueries).toBe(0);
      measurements.push({
        tasks: count,
        durationMs: 5100,
        metrics,
        tabQueries,
      });
      await worker.evaluate('globalThis.tabQueries = 0');
      await panel.evaluate(
        "Promise.all(Array.from({length:4}, () => chrome.runtime.sendMessage({method:'panel.read',section:'live'})))",
      );
      expect(await worker.evaluate('globalThis.tabQueries')).toBe(1);
      if (count === 8) {
        const extra = {
          ...tasks[0],
          id: crypto.randomUUID(),
          title: 'Changed by notification',
        };
        await worker.evaluate(
          `chrome.storage.local.set(${JSON.stringify({ tasks: { version: 2, tasks: [...tasks, extra] } })})`,
        );
        await expect(panel.locator('article[id^="task-"]')).toHaveCount(9);
        await panel.evaluate(
          () => new Promise((resolve) => setTimeout(resolve, 200)),
        );
        await panel.evaluate('globalThis.dropNotifications = true');
        const lost = {
          ...extra,
          id: crypto.randomUUID(),
          title: 'Recovered without notification',
        };
        await worker.evaluate(
          `chrome.storage.local.set(${JSON.stringify({ tasks: { version: 2, tasks: [...tasks, extra, lost] } })})`,
        );
        await expect(panel.locator('article[id^="task-"]')).toHaveCount(10, {
          timeout: 20000,
        });
      }
      if (count === 8) {
        await panel.evaluate('globalThis.dropNotifications = false');
        const large = Array.from({ length: 1000 }, () => ({
          ...tasks[0],
          id: crypto.randomUUID(),
          title: 'x'.repeat(200),
          description: 'd'.repeat(300),
        }));
        await worker.evaluate(
          `chrome.storage.local.set(${JSON.stringify({ tasks: { version: 2, tasks: large } })})`,
        );
        await expect
          .poll(() =>
            panel.evaluate(
              "chrome.runtime.sendMessage({method:'panel.read',section:'live'}).then(result => result.ok ? 'ok' : result.error.code)",
            ),
          )
          .toBe('RESPONSE_TOO_LARGE');
        const finished = large.map((t) => ({
          ...t,
          state: { status: 'COMPLETED' },
        }));
        const seed = async (rows: unknown[]) =>
          worker.evaluate(
            `chrome.storage.local.set(${JSON.stringify({ tasks: { version: 2, tasks: rows } })})`,
          );
        await seed([...finished.slice(0, 999), tasks[0]]);
        await panel
          .getByRole('button', { name: 'Review finished task count' })
          .click();
        await panel.getByText('Delete selected (999)', { exact: true }).click();
        await panel
          .getByText('Confirm delete selected (999)', { exact: true })
          .click();
        await expect(panel.locator('article[id^="task-"]')).toHaveCount(1);
        await seed([
          ...finished
            .slice(0, 40)
            .map((t, i) => ({ ...t, title: 'History item ' + i })),
          tasks[0],
        ]);
        await panel.getByRole('tab', { name: 'Finished (40)' }).click();
        await expect(panel.locator('article[id^="task-"]')).toHaveCount(30);
        await panel.getByText('Show more (10 remaining)').click();
        await expect(panel.locator('article[id^="task-"]')).toHaveCount(40);
        await panel.getByText('Filter history (40)').click();
        await panel.getByLabel('Title or agent').fill('item 39');
        await expect(panel.locator('article[id^="task-"]')).toHaveCount(1);
        await panel.getByText('Manage history').click();
        await panel.getByText('Select all 1 match').click();
        await panel.getByText('Clear filters').click();
        await expect(panel.getByText('Delete selected (0)')).toBeDisabled();
        await panel.getByRole('tab', { name: 'Active (1)' }).click();
        await seed([...finished.slice(0, 3), tasks[0]]);
        await panel.getByRole('tab', { name: 'Finished (3)' }).click();
        await panel.getByText('Manage history').click();
        await panel.getByText('Select all', { exact: true }).click();
        await panel.getByText('Delete selected (3)', { exact: true }).click();
        await panel.getByLabel('Also close tabs').check();
        await expect(
          panel.getByText('Confirm delete selected (3)'),
        ).toHaveCount(0);
        await panel.getByRole('checkbox').last().uncheck();
        await panel.getByText('Delete selected (2)', { exact: true }).click();
        await panel
          .getByText('Confirm delete selected (2)', { exact: true })
          .click();
        await expect(
          panel.getByRole('tab', { name: 'Finished (1)' }),
        ).toBeVisible();
        await expect(
          panel.getByRole('tab', { name: 'Active (1)' }),
        ).toBeVisible();
      }
      await panel.close();
    }
    await test.info().attach('panel-cost.json', {
      body: JSON.stringify(measurements, null, 2),
      contentType: 'application/json',
    });
    console.log(JSON.stringify(measurements));
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

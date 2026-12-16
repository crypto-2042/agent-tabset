import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import type { Locator, Page, Worker } from '@playwright/test';
import {
  BridgeSettingsSchema,
  parse,
} from '../../packages/protocol/src/index.js';

// Returns a service worker whose extension APIs are actually usable. Taking
// serviceWorkers()[0] can hand back a worker that is still starting, where
// chrome.storage and chrome.tabs are not yet bound, which surfaces later as
// "Cannot read properties of undefined". This waits for the runtime to answer.
export async function readyWorker(
  context: {
    serviceWorkers(): Worker[];
    waitForEvent(name: 'serviceworker'): Promise<Worker>;
  },
  extensionId?: string,
): Promise<Worker> {
  let found: Worker | undefined;
  await expect
    .poll(
      async () => {
        const candidates = context
          .serviceWorkers()
          .filter((item) => !extensionId || item.url().includes(extensionId));
        for (const candidate of candidates) {
          try {
            if (
              (await candidate.evaluate('typeof chrome.runtime.id')) ===
              'string'
            ) {
              found = candidate;
              return true;
            }
          } catch {
            // A worker mid-teardown cannot evaluate; try the next candidate.
          }
        }
        return false;
      },
      { timeout: 30000 },
    )
    .toBe(true);
  if (!found) throw new Error('No usable service worker.');
  return found;
}

// Settings is its own page (options.html), opened from the toolbar popup through
// chrome.runtime.openOptionsPage(). Opening it here goes through the popup's Settings
// button rather than navigating straight to the URL, so a broken entry point fails
// every settings flow instead of passing on a direct navigation. Returns the settings
// page; the panel keeps running in its own tab, exactly as it does for a user.
export async function setDebugMode(panel: Page, enabled = true) {
  await panel.evaluate(
    `chrome.storage.local.set({ 'debug-mode': ${enabled} })`,
  );
  await expect(panel.locator('main')).toHaveAttribute(
    'data-debug',
    String(enabled),
    { timeout: 10000 },
  );
}

function isOptionsPage(url: string, panel: Page): boolean {
  try {
    const candidate = new URL(url);
    return (
      candidate.protocol === 'chrome-extension:' &&
      candidate.hostname === new URL(panel.url()).hostname &&
      candidate.pathname === '/options.html'
    );
  } catch {
    return false;
  }
}

export async function openSettings(panel: Page): Promise<Page> {
  const existing = panel
    .context()
    .pages()
    .find((page) => !page.isClosed() && isOptionsPage(page.url(), panel));
  if (existing) {
    await expect(
      existing.getByRole('heading', { name: 'Settings', exact: true }),
    ).toBeVisible({ timeout: 10000 });
    await existing.bringToFront();
    return existing;
  }
  const extensionId = new URL(panel.url()).hostname;
  const popup = await panel.context().newPage();
  try {
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    const toggle = popup.getByRole('button', {
      name: 'Settings',
      exact: true,
    });
    await expect(toggle).toBeVisible({ timeout: 10000 });
    await toggle.click();
    await expect
      .poll(
        () =>
          panel
            .context()
            .pages()
            .filter(
              (page) => !page.isClosed() && isOptionsPage(page.url(), panel),
            ).length,
        { timeout: 10000 },
      )
      .toBeGreaterThan(0);
  } finally {
    if (!popup.isClosed()) await popup.close().catch(() => {});
  }
  const settings = panel
    .context()
    .pages()
    .find((page) => !page.isClosed() && isOptionsPage(page.url(), panel));
  if (!settings) throw new Error('The settings page did not open.');
  await expect(
    settings.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible({ timeout: 10000 });
  await settings.bringToFront();
  return settings;
}

// Closing the settings page hands the working surface back to the panel.
export async function closeSettings(panel: Page) {
  for (const page of panel.context().pages()) {
    if (!page.isClosed() && isOptionsPage(page.url(), panel)) {
      await page.close();
    }
  }
  await panel.bringToFront();
}

// Pairs a generated Gateway configuration through the opened Settings page's
// validated panel.configure channel, keeping the Settings entry point exercised.
export async function pairByFile(panel: Page, config: string) {
  const raw: unknown = JSON.parse(await readFile(config, 'utf8'));
  const settingsValue = parse(BridgeSettingsSchema, raw);
  const settings = await openSettings(panel);
  const response: unknown = await settings.evaluate(
    `chrome.runtime.sendMessage(${JSON.stringify({
      method: 'panel.configure',
      settings: settingsValue,
    })})`,
  );
  expect(response).toMatchObject({ ok: true });
  await expect(
    settings.getByLabel(`Gateway ${settingsValue.port}`),
  ).toBeVisible({ timeout: 15000 });
  await closeSettings(panel);
}

export async function showTaskDetails(
  card: Locator,
  view: 'Tabs' | 'Tools' | 'Activity',
) {
  // The disclosure is a blind toggle, so visibility of the overview is the only
  // reliable signal. The old view selector is gone: Overview and Pages are inline,
  // and technical views live under Developer details.
  const overview = card.getByLabel('Task overview');
  const toggle = card.getByRole('button', {
    name: 'Task details',
    exact: true,
  });
  if (!(await overview.isVisible())) {
    await toggle.click({ timeout: 10000 });
    await expect(overview).toBeVisible({ timeout: 10000 });
  }
  if (view === 'Tools' || view === 'Activity') {
    const developer = card.getByText('Developer details', { exact: true });
    const open = await developer.evaluate((element) => {
      const details = element.closest('details');
      return details?.open === true;
    });
    if (!open) await developer.click();
  }
}

export async function loadAllActivity(card: Locator) {
  const button = card.getByRole('button', {
    name: 'Load older activity',
    exact: true,
  });
  for (let page = 0; page < 8 && (await button.isVisible()); page++) {
    await button.click();
    await expect
      .poll(
        async () => !(await button.isVisible()) || (await button.isEnabled()),
      )
      .toBe(true);
  }
  await expect(button).toHaveCount(0);
}

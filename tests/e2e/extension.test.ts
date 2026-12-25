import {
  parse,
  PanelSnapshotSchema,
  AdapterPackageSchema,
  adapterDigests,
} from '../../packages/protocol/src/index.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import {
  DEV_MARKET_TEST_EXTENSION,
  DEV_MARKET_WITH_POPUP_PERMISSION,
  MARKETPLACE_LOOPBACK_ORIGIN,
} from './marketplace-build.js';
import {
  openSettings,
  closeSettings,
  readyWorker,
  setDebugMode,
} from './panel-helpers.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';

test('MV3 worker loads and the Side Panel renders with minimal permissions', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agent-tabset-e2e-'));
  const extensionPath = resolve(DEV_MARKET_WITH_POPUP_PERMISSION);
  try {
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: testBrowserExecutable(),
      headless: true,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    });
    try {
      verifyTestBrowser(context);
      const worker = await readyWorker(context);
      const extensionId = new URL(worker.url()).hostname;
      const legacyEventId = crypto.randomUUID();
      await worker.evaluate(`new Promise((resolve, reject) => {
        const request = indexedDB.open('agent-tabset', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('activity', { autoIncrement: true });
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('activity', 'readwrite');
          tx.objectStore('activity').add({ id: ${JSON.stringify(legacyEventId)}, timestamp: Date.now(), type: 'TRANSPORT_ERROR', argEntries: [{ key: 'verificationCode', value: '735' }] });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
      })`);
      expect(
        await worker.evaluate('typeof chrome.storage.local.setAccessLevel'),
      ).toBe('function');
      const page = await context.newPage();
      await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);

      await expect(
        page.getByRole('heading', { name: 'Tasks', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Settings', exact: true }),
      ).toBeVisible();
      await expect(page.getByText('No tasks yet.')).toBeVisible();
      await expect(page.getByRole('status')).toHaveText('Gateway: unpaired');
      const migrated: unknown =
        await worker.evaluate(`new Promise((resolve, reject) => {
        const request = indexedDB.open('agent-tabset');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const read = db.transaction('activity').objectStore('activity').getAll();
          read.onsuccess = () => { db.close(); resolve(read.result.find((event) => event.id === ${JSON.stringify(legacyEventId)})); };
          read.onerror = () => { db.close(); reject(read.error); };
        };
      })`);
      expect(migrated).toMatchObject({
        id: legacyEventId,
        type: 'TRANSPORT_ERROR',
      });
      expect(migrated).not.toHaveProperty('argEntries');
      await expect(page.getByRole('alert')).toHaveCount(0);
      // The panel is strictly Tasks-only, with no redundant top-level tabs even
      // after Debug mode is enabled.
      await expect(page.getByRole('tab')).toHaveCount(0);
      await expect(
        page.getByRole('region', { name: 'Tasks', exact: true }),
      ).toBeVisible();
      // Settings is its own page: it opens from the toolbar popup, and closing it
      // hands the working surface back to the panel.
      const settings = await openSettings(page);
      await expect(
        settings.getByRole('heading', { name: 'Settings', exact: true }),
      ).toBeVisible();
      await expect(
        settings.getByRole('button', { name: 'Run diagnostics' }),
      ).toHaveCount(0);
      await expect(settings.getByLabel('Diagnostic results')).toContainText(
        'Not paired',
      );
      expect(
        await page.evaluate(
          "chrome.runtime.sendMessage({method:'gateway.diagnose'})",
        ),
      ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
      for (const instruction of [
        'codex plugin marketplace add crypto-2042/agent-tabset',
        'codex plugin add agent-tabset@agent-tabset',
      ]) {
        await expect(
          settings.getByText(instruction, { exact: true }),
        ).toBeVisible();
      }
      for (const [name, cli] of [
        ['Claude Code', 'claude'],
        ['CodeBuddy Code', 'codebuddy'],
      ] as const) {
        await settings.getByRole('button', { name, exact: true }).click();
        await expect(
          settings.getByText(
            cli +
              ' plugin marketplace add ' +
              (cli === 'claude' ? 'crypto-2042/agent-tabset' : './'),
            {
              exact: true,
            },
          ),
        ).toBeVisible();
        await expect(
          settings.getByText(
            cli + ' plugin install agent-tabset@agent-tabset',
            { exact: true },
          ),
        ).toBeVisible();
        await expect(settings.getByText('sh install-codex.sh')).toHaveCount(0);
      }
      await settings
        .getByRole('link', { name: 'Site access', exact: true })
        .click();
      await expect(settings).toHaveURL(/#section-site-access$/);
      const siteAccess = settings.getByLabel('Site access grants');
      await siteAccess
        .getByText('Grant access to a site', { exact: true })
        .click();
      const siteDialog = siteAccess.getByRole('dialog', {
        name: 'Grant access to a site',
      });
      await expect(siteDialog).toBeVisible();
      await siteDialog.getByLabel('Host', { exact: true }).fill('invalid host');
      await siteDialog
        .getByRole('button', { name: 'Grant site access' })
        .click();
      await expect(siteDialog.getByRole('alert')).toContainText(
        'Enter a host name',
      );
      await settings.keyboard.press('Escape');
      await expect(siteDialog).toHaveCount(0);
      await siteAccess
        .getByRole('button', { name: 'Grant access to a site' })
        .click();
      await expect(
        siteAccess.getByLabel('Include subdomains'),
      ).not.toBeChecked();
      await expect(
        siteAccess.getByRole('button', { name: 'Grant all-site access' }),
      ).toBeHidden();
      await settings.setViewportSize({ width: 960, height: 800 });
      await settings.screenshot({
        path: test.info().outputPath('settings-scope.png'),
        fullPage: true,
      });
      const manager = await context.newPage();
      await manager.goto(`chrome://extensions/?id=${extensionId}`);
      await manager.locator('extensions-manager').waitFor();
      // In the isolated profile, preapprove these origins through Chrome's
      // developer API. Settings still makes its real optional permission request.
      await manager.evaluate(`(async () => {
        for (const origin of ['https://scope.example/*', 'https://*/*', 'http://*/*'])
          await chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, origin);
      })()`);
      await manager.close();
      await settings.bringToFront();
      await siteAccess
        .getByLabel('Host', { exact: true })
        .fill('scope.example');
      await expect(siteAccess).toContainText('https://scope.example/*');
      await expect(
        siteAccess.getByLabel('Allow pop-ups for this site'),
      ).not.toBeChecked();
      await siteAccess.getByLabel('Allow pop-ups for this site').check();
      await siteAccess
        .getByRole('button', { name: 'Grant site access', exact: true })
        .click();
      await expect(siteAccess.getByLabel('Site grant')).toContainText(
        'scope.example',
      );
      await expect(siteDialog).toHaveCount(0);
      await expect(siteAccess.getByText('Site access granted')).toBeVisible();
      await expect(
        siteAccess.getByRole('button', { name: 'Dismiss result' }),
      ).toHaveCount(0);
      await expect(siteAccess.getByText('Site access granted')).toHaveCount(0);
      const popupSetting = () =>
        worker.evaluate(
          'chrome.contentSettings.popups.get({ primaryUrl: "https://scope.example" })',
        );
      await expect.poll(popupSetting).toMatchObject({ setting: 'allow' });
      expect(
        await worker.evaluate(
          'chrome.contentSettings.popups.get({ primaryUrl: "https://sub.scope.example" })',
        ),
      ).toMatchObject({ setting: 'block' });
      await siteAccess
        .getByText('Access to all sites', { exact: true })
        .click();
      await siteAccess
        .getByRole('button', { name: 'Grant all-site access', exact: true })
        .click();
      await expect(
        siteAccess.getByText('All HTTP and HTTPS sites allowed', {
          exact: true,
        }),
      ).toBeVisible();
      await siteAccess
        .getByRole('button', { name: 'Remove all-site access', exact: true })
        .click();
      await siteAccess
        .getByRole('button', {
          name: 'Confirm remove all-site access',
          exact: true,
        })
        .click();
      await expect(
        siteAccess.getByText('All HTTP and HTTPS sites allowed', {
          exact: true,
        }),
      ).toHaveCount(0);
      const restore = siteAccess.getByRole('button', {
        name: 'Restore previous sites',
        exact: true,
      });
      await expect(restore).toBeVisible();
      await restore.click();
      await expect(siteAccess.getByLabel('Site grant')).toContainText(
        'scope.example',
      );
      const permissionChecks: unknown = await worker.evaluate(`Promise.all([
        chrome.permissions.contains({ origins: ['https://scope.example/*'] }),
        chrome.permissions.contains({ origins: ['https://*/*'] }),
        chrome.permissions.contains({ origins: ['http://*/*'] })
      ])`);
      expect(permissionChecks).toEqual([true, false, false]);
      await expect.poll(popupSetting).toMatchObject({ setting: 'block' });
      await siteAccess
        .getByRole('button', { name: 'Grant access to a site' })
        .click();
      await siteAccess
        .getByLabel('Host', { exact: true })
        .fill('scope.example');
      await expect(
        siteAccess.getByLabel('Allow pop-ups for this site'),
      ).not.toBeChecked();
      await siteAccess
        .getByRole('button', { name: 'Grant site access', exact: true })
        .click();
      await expect(siteDialog).toHaveCount(0);
      await siteAccess
        .getByRole('button', { name: 'Grant access to a site' })
        .click();
      await expect(siteAccess.getByLabel('Host', { exact: true })).toHaveValue(
        '',
      );
      expect(await popupSetting()).toMatchObject({ setting: 'block' });
      await siteAccess
        .getByLabel('Host', { exact: true })
        .fill('scope.example');
      await siteAccess.getByLabel('Allow pop-ups for this site').check();
      await siteAccess
        .getByRole('button', { name: 'Grant site access', exact: true })
        .click();
      await expect.poll(popupSetting).toMatchObject({ setting: 'allow' });
      await siteAccess
        .getByRole('button', { name: 'Remove access', exact: true })
        .click();
      await siteAccess
        .getByRole('button', { name: 'Confirm remove access', exact: true })
        .click();
      await expect.poll(popupSetting).toMatchObject({ setting: 'block' });
      await closeSettings(page);
      await setDebugMode(page);
      await expect(page.getByRole('tab')).toHaveCount(0);
      for (const width of [320, 380, 440]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({
          colorScheme: width === 380 ? 'dark' : 'light',
        });
        expect(
          await page.evaluate('document.documentElement.scrollWidth'),
        ).toBeLessThanOrEqual(width);
        await page.screenshot({
          path: test.info().outputPath(`navigation-${width}.png`),
        });
      }
      await page.close();
      // Inspect the packaged manifest without making application browser calls.
      const manifest: unknown = JSON.parse(
        await readFile(
          join(DEV_MARKET_TEST_EXTENSION, 'manifest.json'),
          'utf8',
        ),
      );
      expect(manifest).toMatchObject({
        manifest_version: 3,
        version: '0.2.4',
        minimum_chrome_version: '140.0.7339.207',
        permissions: [
          'sidePanel',
          'storage',
          'tabs',
          'tabGroups',
          'scripting',
          'activeTab',
          'alarms',
          'userScripts',
        ],
        side_panel: { default_path: 'sidepanel.html' },
        content_security_policy: {
          extension_pages: `script-src 'self'; object-src 'self'; connect-src ws://127.0.0.1:* http://127.0.0.1:* ${MARKETPLACE_LOOPBACK_ORIGIN} https://*/packages/ https://*/catalog/v1/index.json http://*:*/packages/ http://*:*/catalog/v1/index.json`,
        },
      });
      expect(manifest).not.toHaveProperty('externally_connectable');
      expect(manifest).toHaveProperty('optional_permissions', [
        'contentSettings',
      ]);
      expect(manifest).not.toHaveProperty('host_permissions');
      expect(manifest).toHaveProperty('content_scripts', [
        expect.objectContaining({
          all_frames: false,
          run_at: 'document_start',
          matches: ['http://127.0.0.1/adapters/*'],
        }),
      ]);
    } finally {
      await context.close();
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

// Presentation fixture only: real runtime authorization remains covered by the
// Adapter/native/workspace suites. No production state or tool is mutated here.
test('crowded panel preserves focus, bounds history and scopes action feedback', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agent-tabset-panel-'));
  const extensionPath = resolve(DEV_MARKET_TEST_EXTENSION);
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: testBrowserExecutable(),
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  try {
    verifyTestBrowser(context);
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    const extensionId = new URL(worker.url()).hostname;
    const page = await context.newPage();
    const taskId = crypto.randomUUID();
    const owner = crypto.randomUUID();
    const callId = crypto.randomUUID();
    const now = Date.now();
    const fixture = parse(PanelSnapshotSchema, {
      paired: true,
      connection: 'connected',
      debugMode: true,
      connections: [],
      siteGrants: [],
      tasks: [
        {
          id: taskId,
          title: `Review ${'long-title-'.repeat(15)}`,
          owner: { connectionId: owner, client: { type: 'unknown' } },
          state: { status: 'RUNNING' },
          createdAt: now - 1500,
          updatedAt: now,
        },
        {
          id: crypto.randomUUID(),
          title: 'Disconnected task',
          owner: { connectionId: owner, client: { type: 'unknown' } },
          state: { status: 'PAUSED', reason: 'GATEWAY_DISCONNECTED' },
          createdAt: now,
          updatedAt: now,
        },
        ...['codebuddy', 'opencode', 'zcode', 'qoder'].map((type) => ({
          id: crypto.randomUUID(),
          title: type,
          owner: { connectionId: owner, client: { type } },
          state: { status: 'RUNNING' },
          createdAt: now - 2000,
          updatedAt: now - 2000,
        })),
      ],
      tabs: [],
      tools: [
        {
          id: 'fixture-read',
          taskId,
          tabId: 1,
          documentId: 'fixture',
          source: 'native',
          origin: 'https://example.test',
          name: 'Read title',
          description: 'Read the title',
          inputSchema: {},
          discoveredAt: now - 1000,
          annotations: { readOnlyHint: true },
        },
        {
          id: 'fixture-write',
          taskId,
          tabId: 1,
          documentId: 'fixture',
          source: 'native',
          origin: 'https://example.test',
          name: 'Write title',
          description: 'Change the title',
          inputSchema: {},
          discoveredAt: now - 1000,
          annotations: { readOnlyHint: false },
        },
      ],
      tabDetails: [],
      adapters: [],
      activity: [
        {
          id: crypto.randomUUID(),
          timestamp: now - 500,
          type: 'TOOL_CALL_COMPLETED',
          taskId,
          tabId: 1,
          toolId: 'fixture-read',
          callId,
          toolName: 'Read title',
          origin: 'https://example.test',
          argEntries: [{ key: 'query', value: 'release' }],
          actor: 'agent',
          risk: 'READ',
          durationMs: 42,
        },
        {
          id: crypto.randomUUID(),
          timestamp: now - 542,
          type: 'TOOL_CALL_STARTED',
          taskId,
          tabId: 1,
          toolId: 'fixture-read',
          callId,
          toolName: 'Read title',
          origin: 'https://example.test',
          argEntries: [{ key: 'query', value: 'release' }],
          actor: 'agent',
          risk: 'READ',
        },
        {
          id: crypto.randomUUID(),
          timestamp: now - 650,
          type: 'TOOL_DISCOVERY_FAILED',
          taskId,
          tabId: 2,
          origin: 'https://blocked.test',
          code: 'HOST_PERMISSION_REQUIRED',
          durationMs: 12,
        },
        {
          id: crypto.randomUUID(),
          timestamp: now - 1000,
          type: 'TOOLS_DISCOVERED',
          taskId,
          tabId: 1,
          origin: 'https://example.test',
          toolCount: 2,
        },
        {
          id: crypto.randomUUID(),
          timestamp: now - 1200,
          type: 'TAB_OPENED',
          taskId,
          tabId: 1,
          origin: 'https://example.test',
        },
        {
          id: crypto.randomUUID(),
          timestamp: now - 1500,
          type: 'TASK_CREATED',
          taskId,
        },
      ],
      userScriptsAvailable: false,
      allSitesAccess: false,
      runtimeAttention: {
        source: 'runtime',
        available: true,
        issues: [{ kind: 'user_scripts_unavailable' }],
      },
    });
    await page.addInitScript((json) => {
      const snapshot = JSON.parse(json) as {
        tasks: Array<{ updatedAt: number; title: string }>;
        adapters: unknown[];
        activity: unknown[];
      };
      const chromeApi: unknown = Reflect.get(globalThis, 'chrome');
      if (typeof chromeApi !== 'object' || chromeApi === null)
        throw new Error('Chrome missing');
      const runtime: unknown = Reflect.get(chromeApi, 'runtime');
      if (typeof runtime !== 'object' || runtime === null)
        throw new Error('Runtime missing');
      Object.defineProperty(runtime, 'sendMessage', {
        value: async (input: unknown) => {
          const method: unknown =
            typeof input === 'object' && input !== null
              ? Reflect.get(input, 'method')
              : undefined;
          const data = document.documentElement.dataset;
          if (method === 'panel.read') {
            const section: unknown =
              typeof input === 'object' && input !== null
                ? Reflect.get(input, 'section')
                : undefined;
            if (section === 'adapters')
              return { ok: true, page: { section, data: snapshot.adapters } };
            if (section === 'activity' && data.activityReady !== 'yes')
              return {
                ok: false,
                error: {
                  code: 'INTERNAL_ERROR',
                  message: 'An internal error occurred.',
                },
              };
            if (section === 'activity') {
              const older =
                typeof input === 'object' &&
                input !== null &&
                'cursor' in input;
              if (older)
                data.olderReads = String(Number(data.olderReads ?? 0) + 1);
              return {
                ok: true,
                page: {
                  section,
                  data: {
                    items: older
                      ? snapshot.activity.slice(3)
                      : snapshot.activity.slice(0, 3),
                    ...(older ? {} : { nextCursor: 'page.' + 'b'.repeat(64) }),
                    total: snapshot.activity.length,
                    revision: 'a'.repeat(64),
                  },
                },
              };
            }
            data.snapshots = String(Number(data.snapshots ?? 0) + 1);
            if (data.delaySnapshot === 'yes') {
              delete data.delaySnapshot;
              await new Promise((resolve) => setTimeout(resolve, 1800));
              data.lateFinished = 'yes';
              return {
                ok: false,
                error: {
                  code: 'GATEWAY_DISCONNECTED',
                  message: 'The gateway is disconnected.',
                },
              };
            }
            if (data.failSnapshot === 'yes')
              return {
                ok: false,
                error: {
                  code: 'GATEWAY_DISCONNECTED',
                  message: 'The gateway is disconnected.',
                },
              };
            if (data.changeTask === 'yes') {
              const first = snapshot.tasks[0];
              if (first)
                snapshot.tasks[0] = {
                  ...first,
                  updatedAt: Date.now(),
                  title: 'Changed task',
                };
            }
            const live = Object.fromEntries(
              Object.entries(snapshot).filter(
                ([key]) => key !== 'adapters' && key !== 'activity',
              ),
            );
            return { ok: true, page: { section: 'live', data: live } };
          }
          data.operations = String(Number(data.operations ?? 0) + 1);
          await new Promise((resolve) => setTimeout(resolve, 1500));
          return {
            ok: false,
            error: {
              code: 'INVALID_TASK_TRANSITION',
              message: 'The task cannot make this state transition.',
            },
          };
        },
      });
    }, JSON.stringify(fixture));
    await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    const card = page.locator(`#task-${taskId}`);
    await expect(card).toBeVisible();
    await expect(
      card.getByRole('button', { name: 'Complete', exact: true }),
    ).toHaveCount(0);
    await expect(
      card.getByRole('button', { name: 'Delete task' }),
    ).toBeHidden();
    for (const name of ['CodeBuddy', 'OpenCode', 'ZCode', 'Qoder']) {
      const glyph = page
        .getByRole('img', { name: `Agent: ${name}` })
        .locator('.agent-glyph');
      await expect(glyph).toBeVisible();
      if (name === 'OpenCode')
        await expect(glyph.locator('path')).toHaveCount(1);
      else
        await expect
          .poll(() =>
            glyph.evaluate(
              (image) =>
                image instanceof HTMLImageElement && image.naturalWidth > 0,
            ),
          )
          .toBe(true);
    }
    await expect(
      page.getByText('Gateway: connected', { exact: true }),
    ).toBeAttached();
    await expect(page.getByText(/Connection refresh:/)).toHaveCount(0);
    await card
      .getByRole('button', { name: 'Task details', exact: true })
      .click();
    await card.getByText('Developer details', { exact: true }).click();
    await expect(card.getByLabel('Activity').getByRole('alert')).toHaveText(
      'Activity refresh: An internal error occurred. (INTERNAL_ERROR)',
    );
    await page.evaluate(() => {
      document.documentElement.dataset.activityReady = 'yes';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(card.getByLabel('Activity').getByRole('alert')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-older-reads', '1');
    await expect(
      card.getByRole('button', { name: 'Load older activity' }),
    ).toHaveCount(0);
    await card.getByText('Developer details', { exact: true }).click();
    await card
      .getByRole('button', { name: 'Hide details', exact: true })
      .click();
    await expect(card.getByLabel('Task overview')).toBeHidden();
    await expect(
      page.getByText('1 verified runtime issue', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Open extension details' }),
    ).toBeHidden();
    await expect(
      card.getByText('AI agent disconnected', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('Gateway: connected', { exact: true }),
    ).toBeAttached();
    await expect(
      page.getByRole('tablist', { name: 'Developer views' }),
    ).toHaveCount(0);
    await expect(card.locator('.task-meta')).toContainText('1 tool');
    await expect(card.locator('.task-meta')).not.toContainText('2 tools');
    const detailsToggle = card.getByRole('button', {
      name: 'Task details',
      exact: true,
    });
    await expect(detailsToggle.locator('svg')).toBeVisible();
    await expect(detailsToggle).toHaveText('');
    await expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
    await detailsToggle.focus();
    await page.keyboard.press('Enter');
    const steps = card.getByLabel('Execution steps', { exact: true });
    await expect(steps).toContainText('example.test');
    await expect(steps).toContainText('Read title');
    await expect(steps).toContainText('query: release');
    await expect(steps.locator('.page-steps .step-tags .tag')).toHaveText([
      'Succeeded',
      'Read-only',
      '42 ms',
    ]);
    await expect(steps.locator('.task-steps > li > .task-step-tag')).toHaveText(
      ['Page 1', 'Page 2', 'Page 1'],
    );
    await expect(steps).not.toContainText('Tab 1');
    await expect(steps).not.toContainText('Write title');
    await expect(card.getByLabel('Tools used', { exact: true })).toHaveCount(0);
    const developer = card.getByText('Developer details', { exact: true });
    const taskActivity = card.getByLabel('Activity', { exact: true });
    await expect(taskActivity).toBeHidden();
    await developer.click();
    await expect(taskActivity).toBeVisible();
    const debugOverview = card.getByLabel('Debug overview', { exact: true });
    await expect(debugOverview).toBeVisible();
    await expect(debugOverview).toContainText('42 ms in tools');
    await expect(card.getByLabel('Search tools')).toHaveCount(0);
    await developer.click();
    await card.getByRole('button', { name: 'Open task activity' }).click();
    await expect(taskActivity).toBeFocused();
    await taskActivity.getByText(/^Event log ·/).click();
    const log = taskActivity.getByLabel('Filtered events');
    await expect(log).toHaveValue(/TOOL_CALL_COMPLETED/);
    await expect(log).not.toHaveValue(/release|argEntries|example.test/);
    await taskActivity.getByLabel('Errors only').check();
    await expect(log).toHaveValue(/HOST_PERMISSION_REQUIRED/);
    await expect(log).not.toHaveValue(/TOOL_CALL_COMPLETED/);
    await taskActivity.getByLabel('Filter events').fill('missing-code');
    await expect(taskActivity.getByText('No matching events')).toBeVisible();
    await taskActivity.getByText(/^Event log ·/).click();
    await expect(taskActivity.locator('.tree-call')).toHaveCount(1);
    await expect(
      taskActivity.locator('.tree-branch:has(.tree-call) .tree-page-tag'),
    ).toHaveText('Page 1');
    await expect(taskActivity).toContainText('Read title');
    await expect(taskActivity).toContainText('completed');
    await expect(taskActivity).toContainText('42 ms');
    await expect(taskActivity).toContainText('query');
    await expect(taskActivity).toContainText('release');
    await expect(taskActivity).not.toContainText('long-title-');
    await expect(taskActivity).not.toContainText('tab 1');
    await expect(taskActivity.getByText('Event identifiers')).toHaveCount(0);
    await expect(
      taskActivity.getByLabel('Latest tool discovery by page'),
    ).toContainText('HOST_PERMISSION_REQUIRED');
    await expect(
      taskActivity.getByText(
        'Site access required · HOST_PERMISSION_REQUIRED',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(taskActivity.getByRole('combobox')).toHaveCount(0);
    await expect(taskActivity.getByRole('checkbox')).toHaveCount(0);
    await expect(
      taskActivity.getByRole('button', { name: 'Copy diagnostic summary' }),
    ).toHaveCount(0);
    await expect(developer.locator('..').locator('summary')).toHaveCount(1);

    const hideToggle = card.getByRole('button', {
      name: 'Hide details',
      exact: true,
    });
    await expect(hideToggle).toHaveAttribute('aria-expanded', 'true');
    await hideToggle.focus();
    const snapshots = Number(
      await page.locator('html').getAttribute('data-snapshots'),
    );
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    await expect
      .poll(async () =>
        Number(await page.locator('html').getAttribute('data-snapshots')),
      )
      .toBeGreaterThan(snapshots);
    await expect(hideToggle).toBeFocused();
    await card.getByRole('button', { name: 'Complete', exact: true }).click();
    await expect(
      card.getByText('Open browser tabs will be kept.'),
    ).toBeVisible();
    await expect(
      card.getByRole('button', { name: 'Confirm complete', exact: true }),
    ).toBeVisible();
    await expect(
      card.getByRole('button', { name: 'Complete', exact: true }),
    ).toBeVisible({ timeout: 5000 });
    expect(
      await page.locator('html').getAttribute('data-operations'),
    ).toBeNull();
    await card.getByRole('button', { name: 'Complete', exact: true }).click();
    await page.evaluate(() => {
      document.documentElement.dataset.changeTask = 'yes';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(
      card.getByRole('heading', { name: 'Changed task', exact: true }),
    ).toBeVisible();
    await expect(
      card.getByRole('button', { name: 'Confirm complete', exact: true }),
    ).toHaveCount(0);
    await page.evaluate(() => {
      delete document.documentElement.dataset.changeTask;
    });
    await card.getByRole('button', { name: 'Complete', exact: true }).click();
    await card
      .getByRole('button', { name: 'Confirm complete', exact: true })
      .click();
    await expect(
      card.getByRole('button', { name: 'Complete', exact: true }),
    ).toBeDisabled();
    await expect(card.getByRole('alert')).toContainText('state transition');
    await expect(page.locator('html')).toHaveAttribute('data-operations', '1');
    // Recovering a snapshot must not erase the local operation failure.
    await page.evaluate(() => {
      document.documentElement.dataset.failSnapshot = 'yes';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.getByText(/Connection refresh:/)).toBeVisible();
    await page.evaluate(() => {
      delete document.documentElement.dataset.failSnapshot;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.getByText(/Connection refresh:/)).toHaveCount(0);
    await expect(card.getByRole('alert')).toContainText('state transition');
    await page.evaluate(() => {
      document.documentElement.dataset.delaySnapshot = 'yes';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    await expect(page.locator('html')).toHaveAttribute(
      'data-late-finished',
      'yes',
    );
    await expect(page.getByText(/Connection refresh:/)).toHaveCount(0);
    await expect(card.getByRole('alert')).toContainText('state transition');
    await card.getByRole('button', { name: 'Dismiss result' }).click();
    await expect(card.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-operations', '1');
    await page.evaluate(() => window.scrollTo(0, 0));

    for (const width of [320, 380, 440]) {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        await page.screenshot({
          path: test.info().outputPath(`crowded-${width}-${colorScheme}.png`),
        });
      }
    }
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('Settings isolates sections and pages large adapter and site lists', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agent-tabset-settings-'));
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
    const id = new URL(worker.url()).hostname;
    const manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${id}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(`(async()=>{for(let i=0;i<72;i++)await chrome.developerPrivate.addHostPermission(${JSON.stringify(id)},'https://site'+String(i).padStart(2,'0')+'.example/*');
 await chrome.developerPrivate.updateExtensionConfiguration({extensionId:${JSON.stringify(id)},userScriptsAccess:true});})()`);
    await manager.close();
    const adapters = await Promise.all(
      [
        'Calendar',
        'Issue tracker',
        'Reports',
        'Finance',
        'Inventory',
        'Projects',
        'Support',
        'Notes',
      ].map(async (name, i) => {
        const pack = parse(AdapterPackageSchema, {
          manifest: {
            id: 'example-' + i,
            name,
            version: '1.0.0',
            schemaVersion: 2,
            origin: 'https://site0' + i + '.example',
            entry: 'index.js',
            tools: [{ name: 'read_data_' + i, risk: 'READ' }],
          },
          source: '// list fixture',
        });
        return {
          manifest: pack.manifest,
          ...(await adapterDigests(pack)),
          installedAt: 1,
          enabled: i % 2 === 0,
          revision: crypto.randomUUID(),
          provenance: { kind: 'local-import' },
        };
      }),
    );
    await worker.evaluate(`(async()=>{
 const adapters=${JSON.stringify(adapters)};
 await new Promise((resolve,reject)=>{
 const request=indexedDB.open('agent-tabset-adapters',1);
 request.onupgradeneeded=()=>request.result.createObjectStore('sources');
 request.onsuccess=()=>{
 const transaction=request.result.transaction('sources','readwrite');
 for(const record of adapters)transaction.objectStore('sources').put('// list fixture',record.revision);
 transaction.oncomplete=()=>{request.result.close();resolve()};transaction.onerror=reject;
 };
 request.onerror=reject;
 });
 await chrome.storage.local.set({adapters:{version:2,adapters}});
 })()`);
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    const settings = await openSettings(panel);
    // Developer preapproval avoids a native prompt. Chrome still requires a real request.
    expect(
      await settings.evaluate(
        `chrome.permissions.request({origins:Array.from({length:72},(_,i)=>'https://site'+String(i).padStart(2,'0')+'.example/*')})`,
      ),
    ).toBe(true);
    const navigate = async (name: string) =>
      settings.getByRole('link', { name, exact: true }).click();
    await navigate('Adapters');
    await expect(settings.getByRole('region', { name: 'Gateway' })).toHaveCount(
      0,
    );
    await expect(settings.locator('.adapter-row')).toHaveCount(5);
    await expect(settings.getByText('Installed (8)')).toBeVisible();
    await settings.screenshot({
      path: test.info().outputPath('adapters.png'),
      fullPage: true,
    });
    await settings.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(settings.locator('.adapter-row')).toHaveCount(3);
    await settings.getByRole('searchbox').fill('READ_DATA_7');
    await expect(settings.locator('.adapter-row')).toHaveCount(1);
    await expect(settings.getByLabel('Installed example-7')).toContainText(
      'Notes',
    );
    const row = settings.getByLabel('Installed example-7');
    const details = row.getByRole('button', { name: /^Details/ });
    await details.click();
    const modal = settings.getByRole('dialog');
    await expect(modal).toContainText('read_data_7');
    await expect(modal).toContainText('Read-only');
    await expect(
      modal.getByRole('button', { name: 'Enable', exact: true }),
    ).toBeVisible();
    await expect(modal).not.toContainText('SHA-256');
    await settings.keyboard.press('Escape');
    await expect(details).toBeFocused();
    await settings.getByRole('button', { name: 'Enabled (4)' }).click();
    await expect(
      settings.getByText(/No installed adapters match/),
    ).toBeVisible();
    await settings.getByRole('searchbox').fill('');
    await expect(settings.locator('.adapter-row')).toHaveCount(4);
    await settings.setViewportSize({ width: 360, height: 740 });
    await settings.emulateMedia({ colorScheme: 'dark' });
    expect(
      await settings.evaluate('document.documentElement.scrollWidth'),
    ).toBeLessThanOrEqual(360);
    await navigate('Site access');
    await expect(settings.getByText('Individual sites (72)')).toBeVisible();
    await expect(
      settings.getByLabel('Site grant', { exact: true }),
    ).toHaveCount(12);
    expect(
      await settings.evaluate('document.documentElement.scrollWidth'),
    ).toBeLessThanOrEqual(360);
    await settings.setViewportSize({ width: 1100, height: 880 });
    await settings.screenshot({
      path: test.info().outputPath('sites.png'),
      fullPage: true,
    });
    await settings.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(
      settings.getByText('site12.example', { exact: true }),
    ).toBeVisible();
    await settings.getByRole('searchbox').fill('SITE71');
    await expect(
      settings.getByLabel('Site grant', { exact: true }),
    ).toHaveCount(1);
    const search = await settings.getByRole('searchbox').boundingBox();
    const grant = await settings
      .getByLabel('Site grant', { exact: true })
      .boundingBox();
    if (!search || !grant) throw new Error('Missing site search or grant');
    expect(grant.y - search.y - search.height).toBeGreaterThanOrEqual(12);
    await settings
      .getByRole('button', { name: 'Remove access', exact: true })
      .click();
    await settings
      .getByRole('button', { name: 'Confirm remove access', exact: true })
      .click();
    await expect(
      settings.getByText('No sites match your search.'),
    ).toBeVisible();
    await expect(settings.getByText('Individual sites (71)')).toBeVisible();
    await navigate('Advanced');
    await expect(settings.getByLabel('Show developer details')).toBeVisible();
    await settings.goBack();
    await expect(
      settings.getByRole('heading', { name: 'Site access' }),
    ).toBeVisible();
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

import {
  showTaskDetails,
  openSettings,
  closeSettings,
  pairByFile,
  setDebugMode,
} from './panel-helpers.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import {
  DEV_MARKET_TEST_EXTENSION,
  DEV_MARKET_WITH_POPUP_PERMISSION,
} from './marketplace-build.js';
import { createServer } from 'node:http';
import { createServer as createPortServer } from 'node:net';
import { readFile, mkdtemp, rm, writeFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import {
  parse,
  JsonObjectSchema,
  protocolError,
  TaskResultSchema,
  TabOpenResultSchema,
  ToolListResultSchema,
  AdapterStoreSchema,
  serializeAdapterBundle,
  AdapterPackageSchema,
  adapterDigests,
} from '../../packages/protocol/src/index.js';
import { TestMcpClient } from './mcp-client.js';

async function freePort(): Promise<number> {
  const server = createPortServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

test('User-installed adapter → isolated task tool → revocation', async () => {
  test.setTimeout(90000);
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-adapter-'));
  const html = await readFile('fixtures/native-webmcp/index.html');
  const script = await readFile('fixtures/native-webmcp/dist/fixture.js');
  const fixture = createServer((request, response) => {
    response.setHeader(
      'Content-Type',
      request.url === '/fixture.js' ? 'application/javascript' : 'text/html',
    );
    response.end(
      request.url?.startsWith('/plain')
        ? '<h1>No tools here</h1>'
        : request.url === '/fixture.js'
          ? script
          : html,
    );
  });
  await new Promise<void>((resolve, reject) => {
    fixture.once('error', reject);
    fixture.listen(0, '127.0.0.1', resolve);
  });
  const address = fixture.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing fixture address');
  const origin = `http://127.0.0.1:${address.port}`;
  const extensionPath = join(directory, 'extension');
  await cp(resolve(DEV_MARKET_WITH_POPUP_PERMISSION), extensionPath, {
    recursive: true,
  });
  const launch = () =>
    chromium.launchPersistentContext(join(directory, 'profile'), {
      executablePath: testBrowserExecutable(),
      headless: true,
      ignoreDefaultArgs: ['--disable-popup-blocking'],
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    });
  let context = await launch();
  let client: TestMcpClient | undefined;
  try {
    verifyTestBrowser(context);
    let worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    const extensionId = new URL(worker.url()).hostname;
    const config = join(directory, 'gateway.json');
    await writeFile(
      config,
      JSON.stringify({
        extensionId,
        port: await freePort(),
        secret: 'b'.repeat(64),
      }),
      { mode: 0o600 },
    );
    client = new TestMcpClient(config);
    const mcp = client;
    await mcp.initialize();
    let panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await pairByFile(panel, config);
    await closeSettings(panel);
    // Settings is its own page. Proving the entry point opens and closes it is the
    // contract; the panel itself must stay usable throughout.
    let settings = await openSettings(panel);
    await expect(
      settings.getByRole('heading', { name: 'Settings', exact: true }),
    ).toBeVisible();
    await closeSettings(panel);
    await setDebugMode(panel);
    await expect(panel.getByRole('tab')).toHaveCount(0);
    await expect
      .poll(
        async () => JSON.stringify(await mcp.call('browser_task_list', {})),
        { timeout: 15000 },
      )
      .toBe('{"tasks":[]}');
    const task = parse(
      TaskResultSchema,
      await mcp.call('browser_task_create', {
        title: 'Adapter task',
        description: 'Use the installed adapter.',
        plan: ['Open the fixture', 'Read the title'],
      }),
    ).task;
    await expect(panel.locator(`#task-${task.id}`)).toContainText(
      'Use the installed adapter.',
    );
    await expect(panel.locator(`#task-${task.id}`)).toContainText(
      'Read the title',
    );
    const emptyTask = panel.locator(`#task-${task.id}`);
    await emptyTask
      .getByRole('button', { name: 'Task details', exact: true })
      .click();
    await expect(emptyTask).toContainText(
      'No pages yet. Ask the agent to open a page in this task.',
    );
    await expect(emptyTask).not.toContainText(
      'No description or plan provided by the agent.',
    );
    const opened = parse(
      TabOpenResultSchema,
      await mcp.call('browser_tab_open', {
        taskId: task.id,
        url: `${origin}/plain`,
      }),
    ).tab;
    await expect
      .poll(() =>
        context.pages().some((page) => page.url() === `${origin}/plain`),
      )
      .toBe(true);
    const page = context
      .pages()
      .find((page) => page.url() === `${origin}/plain`);
    if (!page) throw new Error('Fixture missing');
    await page.waitForLoadState();
    const scope = { taskId: task.id, tabId: opened.tabId };
    const rawManifest: unknown = JSON.parse(
      await readFile('fixtures/adapter/adapter.json', 'utf8'),
    );
    const pack = parse(AdapterPackageSchema, {
      manifest: rawManifest,
      source: await readFile('fixtures/adapter/index.js', 'utf8'),
    });
    if (pack.manifest.schemaVersion !== 1)
      throw new Error('Expected legacy fixture');
    const digest = await adapterDigests(pack);
    const initialBundlePath = join(directory, 'fixture-adapter.json');
    await writeFile(initialBundlePath, serializeAdapterBundle(pack));
    // Trusted panel still cannot install without the actual Chrome host grant.
    const denied: unknown = await panel.evaluate(
      `chrome.runtime.sendMessage(${JSON.stringify({ method: 'adapter.install', package: pack, reviewedDigest: digest.packageDigest })})`,
    );
    expect(denied).toMatchObject({
      ok: false,
      error: { code: 'HOST_PERMISSION_REQUIRED' },
    });
    const ensureSettings = async () => {
      settings = await openSettings(panel);
      await settings
        .getByRole('link', { name: 'Adapters', exact: true })
        .click();
      return settings;
    };
    const openLocalImport = async () => {
      const pageForAdapters = await ensureSettings();
      const input = pageForAdapters.getByLabel('Adapter package', {
        exact: true,
      });
      if (!(await input.isVisible()))
        await pageForAdapters
          .getByText('Import local adapter', { exact: true })
          .click();
      return input;
    };
    let manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
    );
    await manager.evaluate(
      `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(extensionId)}, userScriptsAccess: false })`,
    );
    const popupSetting = (url: string) =>
      worker.evaluate(
        `chrome.contentSettings.popups.get({ primaryUrl: ${JSON.stringify(url)} })`,
      );
    const importInput = await openLocalImport();
    await importInput.setInputFiles(initialBundlePath);
    await settings
      .getByRole('button', { name: 'Review adapter', exact: true })
      .click();
    await expect(settings.getByLabel('Adapter review')).toContainText(
      digest.sourceDigest,
    );
    await expect(
      settings.getByRole('button', { name: 'Open extension details' }),
    ).toBeVisible();
    const allowPopups = settings.getByRole('checkbox', {
      name: /Allow pop-ups and new tabs from http:/,
    });
    await expect(allowPopups).not.toBeChecked();
    await allowPopups.check();
    expect(await popupSetting(origin)).toMatchObject({ setting: 'block' });
    await settings
      .getByRole('button', { name: 'Install reviewed adapter' })
      .click();
    expect(await mcp.call('browser_adapter_list', {})).toEqual({
      adapters: [{ domain: '127.0.0.1', description: ['Fixture Adapter'] }],
    });
    let installed = settings.getByLabel('Installed fixture-adapter');
    await expect(installed).toHaveAttribute('data-integrity', 'verified');
    await expect
      .poll(() => popupSetting(origin))
      .toMatchObject({ setting: 'allow' });
    const storageIsolation: unknown =
      await worker.evaluate(`chrome.scripting.executeScript({
      target: { tabId: ${opened.tabId}, frameIds: [0] }, world: 'ISOLATED',
      func: async () => {
        const denied = async area => { try { await chrome.storage[area].get(null); return false; } catch { return true; } };
        return { localDenied: await denied('local'), sessionDenied: await denied('session') };
      }
    })`);
    expect(storageIsolation).toMatchObject([
      { result: { localDenied: true, sessionDenied: true } },
    ]);
    if (test.info().project.name === 'adapter-chrome-140')
      expect(await page.evaluate('typeof document.modelContext')).toBe(
        'undefined',
      );

    expect(await mcp.call('browser_webmcp_discover', scope)).toMatchObject({
      code: 'USER_SCRIPTS_UNAVAILABLE',
    });
    await manager.evaluate(
      `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(extensionId)}, userScriptsAccess: true })`,
    );
    // Isolated user world cannot read page-forged globals or receive privileged APIs.
    await page.evaluate('globalThis.fakeAdapterValue = "forged"');
    const discover = async () => {
      const result = await mcp.call('browser_webmcp_discover', scope);
      expect(result).toHaveProperty('tools');
      return parse(ToolListResultSchema, result).tools;
    };
    const tools = await discover();
    const read = tools.find((tool) => tool.name === 'read_title');
    const dangerous = tools.find((tool) => tool.name === 'dangerous');
    if (!read || !dangerous) throw new Error('Adapter tools missing');
    expect(read.id).toMatch(/:READ$/);
    expect(dangerous.id).toMatch(/:CONSEQUENTIAL$/);
    expect(read).toMatchObject({
      source: 'adapter',
      adapterId: 'fixture-adapter',
      packageDigest: digest.packageDigest,
    });
    const call = (id: string) =>
      mcp.call('browser_webmcp_call', { ...scope, toolId: id, arguments: {} });
    await expect(page.locator('html')).not.toHaveAttribute(
      'data-adapter-loaded',
      'yes',
    );
    expect(await call(read.id)).toEqual({
      status: 'completed',
      value: { title: 'No tools here', pageSpoof: null, privileged: false },
    });
    // Consequential adapter tools execute directly once host permission is granted.
    expect(await call(dangerous.id)).toMatchObject({
      status: 'completed',
      value: true,
    });
    await expect(page.locator('h1')).toHaveText('Modified');
    await page.locator('h1').evaluate((element) => {
      element.textContent = 'No tools here';
    });
    // Active owned tab shows discovered tool count in the toolbar badge.
    await page.bringToFront();
    await expect
      .poll(() =>
        worker.evaluate(`chrome.action.getBadgeText({tabId: ${opened.tabId}})`),
      )
      .toBe(String(tools.length));
    await panel.bringToFront();
    await expect
      .poll(() =>
        worker.evaluate(
          'chrome.tabs.query({active:true,currentWindow:true}).then(([tab]) => chrome.action.getBadgeText({tabId:tab.id}))',
        ),
      )
      .toBe('');

    const taskCard = panel.locator(`#task-${task.id}`);
    await panel.bringToFront();
    await showTaskDetails(taskCard, 'Activity');
    await expect(
      taskCard.getByRole('button', { name: 'Load older activity' }),
    ).toHaveCount(0);
    const taskActivity = taskCard.getByLabel('Activity', { exact: true });
    await expect(taskActivity).toContainText('read_title');
    await expect(taskActivity).toContainText('completed');
    await expect(taskActivity).toContainText('ms');
    await expect(taskActivity.getByText('Event identifiers')).toHaveCount(0);

    const slowControl = tools.find((tool) => tool.name === 'slow_read');
    if (!slowControl) throw new Error('Missing slow tool');
    const cancelledCall = call(slowControl.id);
    await expect(page.locator('html')).toHaveAttribute(
      'data-slow-started',
      'yes',
    );
    await panel.bringToFront();
    await expect(
      taskCard.getByRole('button', { name: 'Pause', exact: true }),
    ).toHaveCount(0);
    expect(
      await mcp.call('browser_task_pause', { taskId: task.id }),
    ).toMatchObject({ task: { state: { status: 'PAUSED' } } });
    expect(await cancelledCall).toMatchObject({ code: 'REQUEST_CANCELLED' });
    await expect(taskCard).toContainText('PAUSED');
    expect(await call(read.id)).toMatchObject({ code: 'TASK_PAUSED' });
    expect(
      await mcp.call('browser_task_resume', { taskId: task.id }),
    ).toMatchObject({ task: { state: { status: 'RUNNING' } } });
    expect(await call(read.id)).toMatchObject({
      code: 'WEBMCP_TOOL_NOT_FOUND',
    });
    await page
      .locator('html')
      .evaluate((element) => element.removeAttribute('data-slow-started'));
    await ensureSettings();
    await installed.getByRole('button', { name: /^Details/ }).click();
    await installed
      .getByRole('button', { name: 'Disable', exact: true })
      .click();
    await expect(installed.getByRole('dialog')).toContainText('Disabled');
    await installed.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(installed).toContainText('Disabled');
    expect(await call(read.id)).toMatchObject({
      code: 'WEBMCP_TOOL_NOT_FOUND',
    });
    expect(await discover()).toEqual([]);
    await ensureSettings();
    await installed.getByRole('button', { name: /^Details/ }).click();
    await installed
      .getByRole('button', { name: 'Enable', exact: true })
      .click();
    await expect(installed.getByRole('dialog')).toContainText('Enabled');
    await installed.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(installed).toHaveAttribute('data-enabled', 'true');
    const rediscovered = (await discover()).find(
      (tool) => tool.name === 'read_title',
    );
    if (!rediscovered) throw new Error('Rediscovery failed');
    await page.reload();
    expect(await call(rediscovered.id)).toMatchObject({
      code: 'WEBMCP_TOOL_NOT_FOUND',
    });
    const otherTask = parse(
      TaskResultSchema,
      await mcp.call('browser_task_create', { title: 'Other adapter task' }),
    ).task;
    const other = parse(
      TabOpenResultSchema,
      await mcp.call('browser_tab_open', {
        taskId: otherTask.id,
        url: `${origin}/plain?other`,
      }),
    ).tab;
    expect(
      await mcp.call('browser_webmcp_discover', {
        taskId: task.id,
        tabId: other.tabId,
      }),
    ).toMatchObject({ code: 'TAB_NOT_OWNED' });
    const unrelated = await context.newPage();
    await unrelated.goto(`${origin}/plain`);
    expect(
      await unrelated.locator('html').getAttribute('data-adapter-loaded'),
    ).toBeNull();
    // No page-supplied object or message can impersonate an installed source.
    await page.evaluate(
      `window.postMessage({ adapterId: 'fixture-adapter', name: 'read_title', source: 'adapter', value: 'forged' }, '*')`,
    );
    const isolatedRead = (await discover()).find(
      (tool) => tool.name === 'read_title',
    );
    if (!isolatedRead) throw new Error('Missing tool');
    expect(await call(isolatedRead.id)).toMatchObject({
      status: 'completed',
      value: { pageSpoof: null, privileged: false },
    });

    const slow = (await discover()).find((tool) => tool.name === 'slow_read');
    if (!slow) throw new Error('Missing slow tool');
    const pending = call(slow.id);
    await expect(page.locator('html')).toHaveAttribute(
      'data-slow-started',
      'yes',
    );
    await panel.evaluate(
      `chrome.permissions.remove({ origins: ['http://127.0.0.1/*'] })`,
    );
    expect(await pending).toMatchObject({ code: 'HOST_PERMISSION_REQUIRED' });
    await expect
      .poll(() => popupSetting(origin))
      .toMatchObject({ setting: 'block' });
    expect(await mcp.call('browser_webmcp_discover', scope)).toMatchObject({
      code: 'HOST_PERMISSION_REQUIRED',
    });
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
    );

    // Site access is re-granted through the owned tab row.
    await panel.bringToFront();
    await expect(
      panel.getByRole('region', { name: 'Tasks', exact: true }),
    ).toBeVisible();
    await showTaskDetails(panel.locator(`#task-${task.id}`), 'Tabs');
    const siteAccess = panel.getByLabel(`Site access ${opened.tabId}`, {
      exact: true,
    });
    await expect(siteAccess).toBeVisible({ timeout: 15000 });
    await siteAccess
      .getByRole('button', { name: 'Review site access', exact: true })
      .click();
    await expect(siteAccess).toContainText('all ports');
    await siteAccess
      .getByRole('button', { name: 'Grant reviewed site access', exact: true })
      .click();
    await expect(siteAccess).toHaveCount(0);

    // A worker restart keeps installed source but clears all document handles.
    const beforeRestart = (await discover()).find(
      (tool) => tool.name === 'read_title',
    );
    if (!beforeRestart) throw new Error('Missing tool');
    const debug = await context.newCDPSession(panel);
    let versionId: string | undefined;
    let stopped = false;
    debug.on('ServiceWorker.workerVersionUpdated', (event: unknown) => {
      const versions = parse(JsonObjectSchema, event)['versions'];
      if (!Array.isArray(versions)) return;
      for (const value of versions) {
        const version = parse(JsonObjectSchema, value);
        if (
          version['scriptURL'] === worker.url() &&
          typeof version['versionId'] === 'string'
        ) {
          versionId = version['versionId'];
          if (version['runningStatus'] === 'stopped') stopped = true;
        }
      }
    });
    await debug.send('ServiceWorker.enable');
    await expect.poll(() => versionId).toBeTruthy();
    if (!versionId) throw new Error('Missing worker');
    await debug.send('ServiceWorker.stopWorker', { versionId });
    await expect.poll(() => stopped).toBe(true);
    await panel.evaluate(
      `chrome.runtime.sendMessage({ method: 'panel.snapshot' })`,
    );
    await expect
      .poll(async () => JSON.stringify(await call(beforeRestart.id)), {
        timeout: 15000,
      })
      .toContain('WEBMCP_TOOL_NOT_FOUND');
    await ensureSettings();
    await expect(installed).toHaveAttribute('data-integrity', 'verified');
    expect((await discover()).some((tool) => tool.name === 'read_title')).toBe(
      true,
    );
    await debug.detach();

    // Tamper with the real IndexedDB source; metadata and the reviewed digest stay intact.
    await panel.evaluate(`new Promise((resolve, reject) => {
      const request = indexedDB.open('agent-tabset-adapters', 1);
      request.onsuccess = () => {
        const db = request.result; const tx = db.transaction('sources', 'readwrite'); const store = tx.objectStore('sources');
        const keys = store.getAllKeys(); keys.onsuccess = () => { for (const key of keys.result) store.put('// tampered source', key); };
        tx.oncomplete = () => { db.close(); resolve(null); }; tx.onerror = () => reject(new Error('Write failed'));
      }; request.onerror = () => reject(new Error('Open failed'));
    })`);
    await settings.reload();
    await expect(installed).toContainText('Adapter integrity check failed.');
    expect(await mcp.call('browser_webmcp_discover', scope)).toMatchObject({
      code: 'ADAPTER_INTEGRITY_FAILED',
    });
    await installed.getByRole('button', { name: /^Details/ }).click();
    await installed
      .getByRole('button', { name: 'Remove', exact: true })
      .click();
    await installed
      .getByRole('button', { name: 'Confirm remove', exact: true })
      .click();
    await expect(installed).toHaveCount(0);
    // Reinstall requires another visible review; corrupted source is never repaired silently.
    const reinstallInput = await openLocalImport();
    await reinstallInput.setInputFiles(initialBundlePath);
    await settings
      .getByRole('button', { name: 'Review adapter', exact: true })
      .click();
    await settings
      .getByRole('button', { name: 'Install reviewed adapter' })
      .click();
    await expect(installed).toHaveAttribute('data-integrity', 'verified');
    // Exercise a real extension version update in a disposable extension copy.
    const builtManifest = parse(
      JsonObjectSchema,
      JSON.parse(await readFile(join(extensionPath, 'manifest.json'), 'utf8')),
    );
    builtManifest['version'] = '0.5.1';
    await writeFile(
      join(extensionPath, 'manifest.json'),
      JSON.stringify(builtManifest),
    );
    await manager.evaluate(
      'chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })',
    );
    await manager.evaluate(
      `chrome.developerPrivate.reload(${JSON.stringify(extensionId)})`,
    );
    await expect
      .poll(
        async () => {
          const candidates = context
            .serviceWorkers()
            .filter((item) => item.url().includes(extensionId));
          for (const candidate of candidates) {
            try {
              const version: unknown = await candidate.evaluate(
                'chrome.runtime.getManifest().version',
              );
              if (version === '0.5.1') {
                worker = candidate;
                return version;
              }
            } catch {
              // A worker mid-teardown cannot evaluate; try the next candidate.
            }
          }
          return undefined;
        },
        { timeout: 30000 },
      )
      .toBe('0.5.1');
    expect(await worker.evaluate('chrome.runtime.getManifest().version')).toBe(
      '0.5.1',
    );
    panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await setDebugMode(panel);
    settings = await openSettings(panel);
    await settings.getByRole('link', { name: 'Adapters', exact: true }).click();
    installed = settings.getByLabel('Installed fixture-adapter');
    await expect(installed).toHaveAttribute('data-integrity', 'verified');
    await panel.bringToFront();
    await expect
      .poll(
        async () => JSON.stringify(await mcp.call('browser_task_list', {})),
        { timeout: 15000 },
      )
      .toContain('Adapter task');
    const updateTask = parse(
      TaskResultSchema,
      await mcp.call('browser_task_create', {
        title: 'After extension update',
      }),
    ).task;
    const updateTab = parse(
      TabOpenResultSchema,
      await mcp.call('browser_tab_open', {
        taskId: updateTask.id,
        url: `${origin}/plain?update`,
      }),
    ).tab;
    scope.taskId = updateTask.id;
    scope.tabId = updateTab.tabId;
    await expect
      .poll(() =>
        context.pages().some((item) => item.url() === `${origin}/plain?update`),
      )
      .toBe(true);
    const updateRead = (await discover()).find(
      (tool) => tool.name === 'read_title',
    );
    if (!updateRead) throw new Error('Adapter did not recover after update');
    expect(await call(updateRead.id)).toMatchObject({
      status: 'completed',
      value: { title: 'No tools here' },
    });
    await panel.setViewportSize({ width: 400, height: 900 });
    await panel.bringToFront();
    await expect(panel.getByRole('status')).toHaveText('Gateway: connected');
    await expect(
      panel.getByRole('heading', {
        name: 'After extension update',
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      panel.getByRole('heading', { name: 'Tasks', exact: true }),
    ).toHaveCount(1);
    await ensureSettings();
    await installed.scrollIntoViewIfNeeded();
    await settings.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => resolve(null)),
          ),
        ),
    );
    await installed.screenshot({
      path: test.info().outputPath('adapter-panel-installed.png'),
    });
    // Browser restart loses session mappings, while reviewed adapter source persists.
    await context.close();
    context = await launch();
    worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await setDebugMode(panel);
    settings = await openSettings(panel);
    await settings.getByRole('link', { name: 'Adapters', exact: true }).click();
    installed = settings.getByLabel('Installed fixture-adapter');
    await expect(installed).toHaveAttribute('data-integrity', 'verified');
    await panel.bringToFront();
    await expect
      .poll(
        async () =>
          JSON.stringify(
            await mcp.call('browser_task_get', { taskId: scope.taskId }),
          ),
        { timeout: 15000 },
      )
      .toContain('PAUSED');
    const restartedTask = parse(
      TaskResultSchema,
      await mcp.call('browser_task_create', { title: 'After browser restart' }),
    ).task;
    const restartedTab = parse(
      TabOpenResultSchema,
      await mcp.call('browser_tab_open', {
        taskId: restartedTask.id,
        url: `${origin}/plain?restart`,
      }),
    ).tab;
    scope.taskId = restartedTask.id;
    scope.tabId = restartedTab.tabId;
    await expect
      .poll(() =>
        context
          .pages()
          .some((item) => item.url() === `${origin}/plain?restart`),
      )
      .toBe(true);
    const restartedRead = (await discover()).find(
      (tool) => tool.name === 'read_title',
    );
    if (!restartedRead)
      throw new Error('Adapter did not recover after browser restart');
    expect(await call(restartedRead.id)).toMatchObject({
      status: 'completed',
      value: { title: 'No tools here' },
    });
    manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    const currentPage = context
      .pages()
      .find((item) => item.url() === `${origin}/plain?restart`);
    if (!currentPage) throw new Error('Missing restarted fixture page');

    const oldAdapter = parse(
      AdapterStoreSchema,
      await worker.evaluate(
        "chrome.storage.local.get('adapters').then(value=>value.adapters)",
      ),
    ).adapters[0];
    if (!oldAdapter) throw new Error('Missing installed adapter');
    const replacement = parse(AdapterPackageSchema, {
      manifest: {
        ...pack.manifest,
        version: '0.3.0',
        matches: [...pack.manifest.matches, 'https://update-review.invalid/*'],
        tools: pack.manifest.tools.map((tool) =>
          tool.name === 'read_title' ? { ...tool, risk: 'WRITE' } : tool,
        ),
      },
      source:
        pack.source +
        '\ndocument.documentElement.dataset.reviewedUpdate = "yes";\n',
    });
    const replacementDigest = (await adapterDigests(replacement)).packageDigest;
    const updateRequest = {
      method: 'adapter.update',
      package: replacement,
      reviewedDigest: replacementDigest,
      expected: {
        revision: oldAdapter.revision,
        packageDigest: oldAdapter.packageDigest,
        enabled: oldAdapter.enabled,
      },
    };
    expect(
      await panel.evaluate(
        `chrome.runtime.sendMessage(${JSON.stringify(updateRequest)})`,
      ),
    ).toMatchObject({ ok: false, error: { code: 'HOST_PERMISSION_REQUIRED' } });
    expect(
      parse(
        AdapterStoreSchema,
        await worker.evaluate(
          "chrome.storage.local.get('adapters').then(value=>value.adapters)",
        ),
      ).adapters[0]?.revision,
    ).toBe(oldAdapter.revision);
    const recoveredOld = (await discover()).find(
      (tool) => tool.name === 'read_title',
    );
    if (!recoveredOld)
      throw new Error('Old installation lost after refused update');
    expect(await call(recoveredOld.id)).toMatchObject({ status: 'completed' });
    const bundlePath = join(directory, 'reviewed-update.json');
    await writeFile(bundlePath, serializeAdapterBundle(replacement));
    const updateInput = await openLocalImport();
    await updateInput.setInputFiles(bundlePath);
    await settings
      .getByRole('button', { name: 'Review adapter', exact: true })
      .click();
    const changes = settings.getByLabel('Adapter update changes', {
      exact: true,
    });
    await expect(changes).toContainText('0.2.0 → 0.3.0');
    await expect(changes).toContainText('https://update-review.invalid/*');
    await expect(changes).toContainText('read_title: READ → WRITE');
    await settings.setViewportSize({ width: 380, height: 900 });
    await changes.screenshot({
      path: test.info().outputPath('adapter-update-review.png'),
    });

    const updatePopups = settings.getByRole('checkbox', {
      name: /Allow pop-ups and new tabs from https:\/\/update-review/,
    });
    await updatePopups.check();
    await settings
      .getByRole('button', { name: 'Cancel adapter review', exact: true })
      .click();
    await expect(changes).toHaveCount(0);
    expect(
      parse(
        AdapterStoreSchema,
        await worker.evaluate(
          "chrome.storage.local.get('adapters').then(value=>value.adapters)",
        ),
      ).adapters[0]?.revision,
    ).toBe(oldAdapter.revision);
    await settings
      .getByRole('button', { name: 'Review adapter', exact: true })
      .click();
    await expect(updatePopups).not.toBeChecked();
    expect(await popupSetting('https://update-review.invalid')).toMatchObject({
      setting: 'block',
    });
    // Changing installation state invalidates a previously displayed review.
    await installed.getByRole('button', { name: /^Details/ }).click();
    await installed
      .getByRole('button', { name: 'Disable', exact: true })
      .click();
    await expect(installed.getByRole('dialog')).toContainText('Disabled');
    await installed.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(
      settings.getByRole('button', {
        name: 'Update reviewed adapter',
        exact: true,
      }),
    ).toBeDisabled();
    await expect(
      settings.getByText(
        'The installed adapter changed. Review this package again before continuing.',
      ),
    ).toBeVisible();
    await installed.getByRole('button', { name: /^Details/ }).click();
    await installed
      .getByRole('button', { name: 'Enable', exact: true })
      .click();
    await expect(installed.getByRole('dialog')).toContainText('Enabled');
    await installed.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(installed).toHaveAttribute('data-enabled', 'true');
    await settings
      .getByRole('button', { name: 'Review adapter', exact: true })
      .click();
    await updatePopups.check();
    await settings.evaluate(
      'globalThis.adapterPermissionRequest = chrome.permissions.request; chrome.permissions.request = () => Promise.resolve(false)',
    );
    await settings
      .getByRole('button', { name: 'Update reviewed adapter', exact: true })
      .click();
    await expect(
      settings.getByText(
        'Site access was not granted. No installation or update was requested.',
        { exact: true },
      ),
    ).toBeVisible();
    expect(
      parse(
        AdapterStoreSchema,
        await worker.evaluate(
          "chrome.storage.local.get('adapters').then(value=>value.adapters)",
        ),
      ).adapters[0]?.revision,
    ).toBe(oldAdapter.revision);
    expect(await popupSetting('https://update-review.invalid')).toMatchObject({
      setting: 'block',
    });
    await settings.evaluate(
      'chrome.permissions.request = globalThis.adapterPermissionRequest',
    );
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'https://update-review.invalid/*')`,
    );
    const oldTools = await discover();
    const oldSlow = oldTools.find((tool) => tool.name === 'slow_read');
    if (!oldSlow) throw new Error('Missing update fixtures');
    await currentPage.locator('html').evaluate((element) => {
      element.setAttribute('data-hold-slow', 'yes');
      element.removeAttribute('data-release-slow');
      element.removeAttribute('data-slow-started');
    });
    const updatingCall = call(oldSlow.id);
    await expect(currentPage.locator('html')).toHaveAttribute(
      'data-slow-started',
      'yes',
    );
    await ensureSettings();
    await settings
      .getByRole('button', { name: 'Update reviewed adapter', exact: true })
      .click();
    expect(await updatingCall).toMatchObject({ code: 'REQUEST_CANCELLED' });
    await expect(installed).toContainText('0.3.0');
    await expect
      .poll(() => popupSetting('https://update-review.invalid'))
      .toMatchObject({ setting: 'allow' });
    await expect(installed).toHaveAttribute('data-integrity', 'verified');
    await expect(currentPage.locator('html')).not.toHaveAttribute(
      'data-reviewed-update',
      'yes',
    );
    expect(await call(recoveredOld.id)).toMatchObject({
      code: 'WEBMCP_TOOL_NOT_FOUND',
    });
    await currentPage
      .locator('html')
      .evaluate((element) => element.removeAttribute('data-hold-slow'));
    const updatedRead = (await discover()).find(
      (tool) => tool.name === 'read_title',
    );
    if (!updatedRead) throw new Error('Updated tools missing');
    await expect(currentPage.locator('html')).not.toHaveAttribute(
      'data-reviewed-update',
      'yes',
    );
    expect(await call(updatedRead.id)).toMatchObject({ status: 'completed' });
    await expect(currentPage.locator('html')).toHaveAttribute(
      'data-reviewed-update',
      'yes',
    );
    expect(updatedRead.annotations?.readOnlyHint).toBe(false);
    expect(updatedRead.id).toMatch(/:WRITE$/);
    expect(await call(updatedRead.id)).toMatchObject({
      status: 'completed',
      value: { title: 'No tools here' },
    });

    await ensureSettings();
    await installed.getByRole('button', { name: /^Details/ }).click();
    await installed
      .getByRole('button', { name: 'Remove', exact: true })
      .click();
    await installed
      .getByRole('button', { name: 'Confirm remove', exact: true })
      .click();
    await expect(installed).toHaveCount(0);
    expect(await call(updatedRead.id)).toMatchObject({
      code: 'WEBMCP_TOOL_NOT_FOUND',
    });
    expect(await discover()).toEqual([]);
    const restartedCard = panel.locator(`#task-${scope.taskId}`);
    await panel.bringToFront();
    await showTaskDetails(restartedCard, 'Tabs');
    await restartedCard
      .getByRole('button', { name: 'Complete', exact: true })
      .click();
    await restartedCard
      .getByRole('button', { name: 'Confirm complete', exact: true })
      .click();
    // Completing moves the card out of Active into Finished, collapsed by default.
    await panel.getByRole('tab', { name: /^Finished \(/ }).click();
    await expect(
      panel.getByRole('tab', { name: /^Finished \(/ }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(restartedCard).toBeVisible({ timeout: 15000 });
    await expect(restartedCard.getByLabel('Task overview')).toBeHidden();
    await restartedCard.getByRole('heading').click();
    await expect(restartedCard.getByLabel('Task overview')).toBeVisible();
    await expect(restartedCard).toContainText('COMPLETED');
    const danger = restartedCard.locator('.task-danger');
    const remove = danger.getByRole('button', {
      name: 'Delete task',
      exact: true,
    });
    await expect(remove.locator('svg')).toBeVisible();
    await expect(remove).toHaveText('');
    await remove.click();
    await expect(danger).toContainText('This cannot be undone.');
    await danger.getByRole('button', { name: 'Cancel' }).click();
    await expect(remove).toBeVisible();
    await remove.click();
    const confirmDelete = danger.getByRole('button', {
      name: 'Confirm delete',
      exact: true,
    });
    await expect(confirmDelete).toHaveAttribute('data-armed', 'true');
    await confirmDelete.click();
    await expect(restartedCard).toHaveCount(0);
    expect(
      await mcp.call('browser_task_resume', { taskId: scope.taskId }),
    ).toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(await worker.evaluate('chrome.userScripts.getScripts()')).toEqual(
      [],
    );
    await manager.close();
  } finally {
    await client?.close();
    await context.close();
    await new Promise<void>((resolve, reject) =>
      fixture.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test('Adapter v2 review and document-pinned route checks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-route-'));
  const fixture = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><h1>Route fixture</h1>');
  });
  await new Promise<void>((resolve, reject) => {
    fixture.once('error', reject);
    fixture.listen(0, '127.0.0.1', resolve);
  });
  const address = fixture.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing fixture address');
  const origin = `http://127.0.0.1:${address.port}`;
  const extensionPath = resolve(DEV_MARKET_TEST_EXTENSION);
  const context = await chromium.launchPersistentContext(
    join(directory, 'profile'),
    {
      executablePath: testBrowserExecutable(),
      headless: true,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    },
  );
  let client: TestMcpClient | undefined;
  try {
    verifyTestBrowser(context);
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    const extensionId = new URL(worker.url()).hostname;
    const config = join(directory, 'gateway.json');
    await writeFile(
      config,
      JSON.stringify({
        extensionId,
        port: await freePort(),
        secret: 'b'.repeat(64),
      }),
      { mode: 0o600 },
    );
    client = new TestMcpClient(config);
    const mcp = client;
    await mcp.initialize();
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await pairByFile(panel, config);
    await setDebugMode(panel);
    const manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
    );
    await manager.evaluate(
      `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(extensionId)}, userScriptsAccess: true })`,
    );
    await manager.close();

    const settings = await openSettings(panel);
    await settings.getByRole('link', { name: 'Adapters', exact: true }).click();

    const tools = ['get_current_context', 'search_issues', 'get_current_issue'];
    const hashTool = 'get_hash_issue';
    const registeredTools = [...tools, hashTool];
    const source = `
      const page = document.documentElement.dataset;
      if (page.hold === 'yes') {
        page.preparing = 'yes';
        while (page.release !== 'yes') await new Promise(resolve => setTimeout(resolve, 20));
      }
      for (const name of ${JSON.stringify(registeredTools)}) {
        agentTabset.registerTool({
          name, description: name, risk: 'READ', inputSchema: { type: 'object' },
          execute: () => {
            if (name === 'search_issues') throw new TypeError('private-fixture-error');
            if (name === 'get_current_issue') page.issueCalls = String(Number(page.issueCalls || 0) + 1);
            if (name === ${JSON.stringify(hashTool)}) {
              page.hashCalls = String(Number(page.hashCalls || 0) + 1);
              return location.hash;
            }
            return location.pathname;
          }
        });
      }
    `;
    const common = {
      id: 'jira-route-fixture',
      name: 'Jira routes',
      entry: 'index.js',
    };
    const declarations = registeredTools.map((name) => ({
      name,
      risk: 'READ',
    }));
    const importPackage = async (manifest: unknown, script = source) => {
      const input = settings.getByLabel('Adapter package', { exact: true });
      if (!(await input.isVisible()))
        await settings
          .getByText('Import local adapter', { exact: true })
          .click();
      const bundle = serializeAdapterBundle(
        parse(AdapterPackageSchema, { manifest, source: script }),
      );
      await input.setInputFiles({
        name: 'jira-routes.json',
        mimeType: 'application/json',
        buffer: Buffer.from(bundle),
      });
      await settings
        .getByRole('button', { name: 'Review adapter', exact: true })
        .click();
    };
    await importPackage({
      ...common,
      schemaVersion: 1,
      version: '1.0.0',
      matches: ['http://127.0.0.1/*'],
      tools: declarations,
    });
    await settings
      .getByRole('button', { name: 'Install reviewed adapter' })
      .click();
    const installed = settings.getByLabel('Installed jira-route-fixture');
    await expect(installed).toHaveAttribute('data-integrity', 'verified');
    await importPackage({
      ...common,
      schemaVersion: 2,
      version: '2.0.0',
      origin,
      tools: declarations.map((tool) => {
        if (tool.name === 'get_current_issue')
          return { ...tool, pathMatches: '^/browse/[^/]+$' };
        if (tool.name === hashTool)
          return { ...tool, pathMatches: '^/app/#/browse/[^/]+$' };
        return tool;
      }),
    });
    const review = settings.getByLabel('Adapter review');
    await expect(review.getByLabel('Current adapter scope')).toContainText(
      'Sites (all ports): http://127.0.0.1/*',
    );
    await expect(review.getByLabel('Replacement adapter scope')).toContainText(
      `Exact Adapter origin: ${origin}`,
    );
    await expect(review).toContainText(
      'Chrome site access (all ports): http://127.0.0.1/*',
    );
    await expect(review.getByLabel('Tool path changes')).toContainText(
      'get_current_issue: All pages → ^/browse/[^/]+$',
    );
    await review
      .getByRole('button', { name: 'Update reviewed adapter' })
      .click();
    await expect(installed).toContainText('2.0.0');
    await expect(installed).toHaveAttribute('data-integrity', 'verified');

    const task = parse(
      TaskResultSchema,
      await mcp.call('browser_task_create', { title: 'Jira pages' }),
    ).task;
    const initialUrl = `${origin}/browse/ABC-123`;
    const tab = parse(
      TabOpenResultSchema,
      await mcp.call('browser_tab_open', {
        taskId: task.id,
        url: initialUrl,
      }),
    ).tab;
    await expect
      .poll(() => context.pages().some((page) => page.url() === initialUrl))
      .toBe(true);
    const page = context.pages().find((page) => page.url() === initialUrl);
    if (!page) throw new Error('Missing route fixture tab');
    const scope = { taskId: task.id, tabId: tab.tabId };
    const discover = async () =>
      parse(
        ToolListResultSchema,
        await mcp.call('browser_webmcp_discover', scope),
      ).tools;
    const call = (toolId: string) =>
      mcp.call('browser_webmcp_call', { ...scope, toolId, arguments: {} });
    const currentIssue = async () => {
      const discovered = await discover();
      expect(discovered.map((tool) => tool.name)).toEqual(tools);
      const issue = discovered.find(
        (tool) => tool.name === 'get_current_issue',
      );
      if (!issue) throw new Error('Missing issue tool');
      return issue.id;
    };
    const search = (await discover()).find(
      (tool) => tool.name === 'search_issues',
    );
    if (!search) throw new Error('Missing failing fixture');
    await panel.bringToFront();
    expect(await call(search.id)).toEqual(protocolError('OUTCOME_UNKNOWN'));
    const card = panel.locator(`#task-${task.id}`);
    await showTaskDetails(card, 'Activity');
    for (const label of ['Execution steps', 'Activity']) {
      const details = card
        .getByLabel(label, { exact: true })
        .locator('.call-failure');
      await expect(details).toContainText('Tool callback');
      await expect(details).toContainText(
        'WEBMCP_EXECUTION_FAILED · TypeError',
      );
      await expect(details).toContainText('Background tab');
    }
    await expect(card).not.toContainText('private-fixture-error');
    await expect(
      card.getByRole('button', { name: 'Open page to check the result' }),
    ).toHaveCount(0);
    expect(page.isClosed()).toBe(false);
    await setDebugMode(panel, false);
    await expect(card.locator('.call-failure')).toHaveCount(0);
    await setDebugMode(panel);
    const issueId = await currentIssue();
    expect(await call(issueId)).toEqual({
      status: 'completed',
      value: '/browse/ABC-123',
    });
    await expect(page.locator('html')).toHaveAttribute('data-issue-calls', '1');

    const dashboard = `${origin}/dashboard`;
    await page.goto(dashboard);
    expect(await call(issueId)).toMatchObject({
      code: 'WEBMCP_TOOL_NOT_FOUND',
    });
    await expect(page.locator('html')).not.toHaveAttribute('data-issue-calls');
    expect((await discover()).map((tool) => tool.name)).toEqual(
      tools.slice(0, 2),
    );

    await page.goto(initialUrl);
    const heldIssueId = await currentIssue();
    await page
      .locator('html')
      .evaluate((element) => element.setAttribute('data-hold', 'yes'));
    const inFlight = call(heldIssueId);
    await expect(page.locator('html')).toHaveAttribute('data-preparing', 'yes');
    // The provider already selected this document. SPA navigation keeps its document ID.
    await page.evaluate(() => {
      history.pushState({}, '', '/dashboard');
      document.documentElement.dataset.release = 'yes';
    });
    await expect(page).toHaveURL(dashboard);
    expect(await inFlight).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
    expect(await call(heldIssueId)).toMatchObject({
      code: 'WEBMCP_TOOL_NOT_FOUND',
    });
    await expect(page.locator('html')).not.toHaveAttribute('data-issue-calls');
    expect((await discover()).map((tool) => tool.name)).toEqual(
      tools.slice(0, 2),
    );

    await page.goto(`${origin}/app/#/browse/ABC-123?tab=activity`);
    const hashTools = await discover();
    expect(hashTools.map((tool) => tool.name)).toEqual([
      ...tools.slice(0, 2),
      hashTool,
    ]);
    const hashIssue = hashTools.find((tool) => tool.name === hashTool);
    if (!hashIssue) throw new Error('Missing hash issue tool');
    expect(await call(hashIssue.id)).toEqual({
      status: 'completed',
      value: '#/browse/ABC-123?tab=activity',
    });
    await page
      .locator('html')
      .evaluate((element) => element.setAttribute('data-hold', 'yes'));
    const hashInFlight = call(hashIssue.id);
    await expect(page.locator('html')).toHaveAttribute('data-preparing', 'yes');
    await page.evaluate(() => {
      history.pushState({}, '', '#/dashboard');
      delete document.documentElement.dataset.hold;
      document.documentElement.dataset.release = 'yes';
    });
    expect(await hashInFlight).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
    expect(await call(hashIssue.id)).toMatchObject({
      code: 'WEBMCP_TOOL_NOT_FOUND',
    });
    await expect(page.locator('html')).toHaveAttribute('data-hash-calls', '1');
    expect((await discover()).map((tool) => tool.name)).toEqual(
      tools.slice(0, 2),
    );

    // Exercise the distributed SDK example in the same reviewed User Scripts world.
    const template = resolve('packages/adapter-sdk/template');
    const manifest = parse(
      JsonObjectSchema,
      JSON.parse(await readFile(join(template, 'adapter.json'), 'utf8')),
    );
    await settings.bringToFront();
    await importPackage(
      { ...manifest, origin },
      await readFile(join(template, 'index.js'), 'utf8'),
    );
    await settings
      .getByRole('button', { name: 'Install reviewed adapter' })
      .click();
    await expect(
      settings.getByLabel('Installed heading-reader'),
    ).toHaveAttribute('data-integrity', 'verified');
    expect(
      (await discover()).some((tool) => tool.name === 'read_heading'),
    ).toBe(false);
    await page.goto(`${origin}/plain`);
    const heading = (await discover()).find(
      (tool) => tool.name === 'read_heading',
    );
    if (!heading) throw new Error('SDK template was not discovered');
    expect(await call(heading.id)).toEqual({
      status: 'completed',
      value: { heading: 'Route fixture' },
    });
    expect(
      await mcp.call('browser_webmcp_call', {
        ...scope,
        toolId: heading.id,
        arguments: { extra: true },
      }),
    ).toMatchObject({ code: 'INVALID_ARGUMENT' });
  } finally {
    await client?.close();
    await context.close();
    await new Promise<void>((resolve, reject) =>
      fixture.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

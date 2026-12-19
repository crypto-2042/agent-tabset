import {
  showTaskDetails,
  openSettings,
  closeSettings,
  pairByFile,
  setDebugMode,
} from './panel-helpers.js';
import { createServer } from 'node:http';
import { createServer as portServer } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import {
  parse,
  AdapterPackageSchema,
  TaskResultSchema,
  TabOpenResultSchema,
  ToolListResultSchema,
  PanelResponseSchema,
  JsonObjectSchema,
  serializeAdapterBundle,
} from '../../packages/protocol/src/index.js';
import { TestMcpClient } from './mcp-client.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import { DEV_MARKET_TEST_EXTENSION } from './marketplace-build.js';
async function freePort() {
  const server = portServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}
// AgentTabset pairs one Gateway at a time. The surviving security property is that
// replacing a pairing derives a NEW owner identity, so the replacement can never
// inherit the previous owner's Tasks, tabs or approvals.
async function singleGateway() {
  test.setTimeout(90000);
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-single-'));
  const fixture = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end(`<h1>${request.url === '/a' ? 'A data' : 'B data'}</h1>`);
  });
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const address = fixture.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  const origin = `http://127.0.0.1:${address.port}`;
  const extension = resolve(DEV_MARKET_TEST_EXTENSION);
  const context = await chromium.launchPersistentContext(
    join(directory, 'profile'),
    {
      executablePath: testBrowserExecutable(),
      headless: true,
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
    },
  );
  let first: TestMcpClient | undefined;
  let buddy: TestMcpClient | undefined;
  let second: TestMcpClient | undefined;
  try {
    verifyTestBrowser(context);
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    const extensionId = new URL(worker.url()).hostname;
    const portA = await freePort();
    const portB = await freePort();
    const fileA = join(directory, 'a.json');
    const fileB = join(directory, 'b.json');
    await writeFile(
      fileA,
      JSON.stringify({ extensionId, port: portA, secret: 'a'.repeat(64) }),
      { mode: 0o600 },
    );
    await writeFile(
      fileB,
      JSON.stringify({ extensionId, port: portB, secret: 'b'.repeat(64) }),
      { mode: 0o600 },
    );
    const pairingA = fileA;
    const pairingB = fileB;
    first = new TestMcpClient(fileA);
    second = new TestMcpClient(fileB);
    await first.initialize('Codex fixture');
    await second.initialize('Claude fixture');
    const a = first;
    const b = second;
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await pairByFile(panel, pairingA);
    await setDebugMode(panel);
    await expect
      .poll(async () => JSON.stringify(await a.call('browser_task_list', {})), {
        timeout: 15000,
      })
      .toBe('{"tasks":[]}');
    const snapshot = async () => {
      const raw: unknown = await panel.evaluate(
        "chrome.runtime.sendMessage({ method: 'panel.snapshot' })",
      );
      const response = parse(PanelResponseSchema, raw);
      if (!response.ok) throw new Error(response.error.code);
      return response.snapshot;
    };
    // Only one Gateway is ever paired; the panel projects a single connection.
    expect((await snapshot()).connections).toHaveLength(1);
    expect((await snapshot()).connections[0]?.port).toBe(portA);
    expect(JSON.stringify(await snapshot())).not.toContain('a'.repeat(64));
    const taskA = parse(
      TaskResultSchema,
      await a.call('browser_task_create', { title: 'Agent A task' }),
    ).task;
    expect(taskA.owner.connectionId[14]).toBe('8');
    const tabA = parse(
      TabOpenResultSchema,
      await a.call('browser_tab_open', {
        taskId: taskA.id,
        url: `${origin}/a`,
      }),
    ).tab;
    const cardA = panel.locator(`#task-${taskA.id}`);
    await expect(cardA).toContainText('RUNNING');
    // Pairing a second Gateway replaces the first rather than adding a peer.
    await pairByFile(panel, pairingB);
    await expect
      .poll(async () => JSON.stringify(await b.call('browser_task_list', {})), {
        timeout: 15000,
      })
      .toBe('{"tasks":[]}');
    expect((await snapshot()).connections).toHaveLength(1);
    expect((await snapshot()).connections[0]?.port).toBe(portB);
    expect(JSON.stringify(await snapshot())).not.toContain('b'.repeat(64));
    // The replaced pairing loses its live authority and its Task pauses.
    await expect(cardA).toContainText('PAUSED');
    // The replacement cannot reach the previous owner's Task or tab.
    expect(
      await b.call('browser_task_get', { taskId: taskA.id }),
    ).toMatchObject({ code: 'TASK_NOT_OWNED' });
    expect(
      await b.call('browser_tab_close', {
        taskId: taskA.id,
        tabId: tabA.tabId,
      }),
    ).toMatchObject({ code: 'TASK_NOT_OWNED' });
    const taskB = parse(
      TaskResultSchema,
      await b.call('browser_task_create', { title: 'Agent B task' }),
    ).task;
    expect(taskB.owner.connectionId).not.toBe(taskA.owner.connectionId);
    expect(taskB.owner.connectionId[14]).toBe('8');
    // Distinct Tasks keep distinct tab groups even under the same owner.
    const groups: unknown = await worker.evaluate(
      `Promise.all([${tabA.tabId}].map(id => chrome.tabs.get(id).then(tab => tab.groupId)))`,
    );
    expect(Array.isArray(groups) && groups.length === 1).toBe(true);
    // Seed the grant through Chrome's settings API, then activate the declared
    // optional host from the Side Panel's own user gesture. The fixture tab is
    // opened afterwards so the injected script runs under the granted origin.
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
    // Install the fixture Adapter, which supplies the read_title tool.
    const rawAdapterManifest: unknown = JSON.parse(
      await readFile('fixtures/adapter/adapter.json', 'utf8'),
    );
    const adapterPack = parse(AdapterPackageSchema, {
      manifest: rawAdapterManifest,
      source: await readFile('fixtures/adapter/index.js', 'utf8'),
    });
    const adapterBundle = join(directory, 'fixture-adapter.json');
    await writeFile(adapterBundle, serializeAdapterBundle(adapterPack));
    const adapterSettings = await openSettings(panel);
    await adapterSettings
      .getByRole('link', { name: 'Adapters', exact: true })
      .click();

    await adapterSettings
      .getByText('Import local adapter', { exact: true })
      .click();
    await adapterSettings
      .getByLabel('Adapter package', { exact: true })
      .setInputFiles(adapterBundle);
    await adapterSettings
      .getByRole('button', { name: 'Review adapter', exact: true })
      .click();
    await adapterSettings
      .getByRole('button', { name: 'Install reviewed adapter', exact: true })
      .click();
    await expect(
      adapterSettings.getByLabel('Installed fixture-adapter'),
    ).toHaveAttribute('data-integrity', 'verified');
    await closeSettings(panel);
    const tabB = parse(
      TabOpenResultSchema,
      await b.call('browser_tab_open', {
        taskId: taskB.id,
        url: `${origin}/b`,
      }),
    ).tab;
    await expect
      .poll(() => context.pages().some((page) => page.url() === `${origin}/b`))
      .toBe(true);
    const groupsB: unknown = await worker.evaluate(
      `Promise.all([${tabA.tabId}, ${tabB.tabId}].map(id => chrome.tabs.get(id).then(tab => tab.groupId)))`,
    );
    expect(Array.isArray(groupsB) && groupsB[0] !== groupsB[1]).toBe(true);
    const discover = async (
      client: TestMcpClient,
      taskId: string,
      tabId: number,
    ) => {
      const raw = await client.call('browser_webmcp_discover', {
        taskId,
        tabId,
      });
      let tools;
      try {
        tools = parse(ToolListResultSchema, raw).tools;
      } catch {
        throw new Error(`discover failed: ${JSON.stringify(raw)}`);
      }
      const tool = tools.find((tool) => tool.name === 'read_title');
      if (!tool) throw new Error(`No read tool: ${JSON.stringify(raw)}`);
      return tool;
    };
    // Native tool registration is asynchronous; poll until the fixture is ready.
    await expect
      .poll(
        async () =>
          JSON.stringify(
            await b.call('browser_webmcp_discover', {
              taskId: taskB.id,
              tabId: tabB.tabId,
            }),
          ),
        { timeout: 15000 },
      )
      .toContain('read_title');
    const readB = await discover(b, taskB.id, tabB.tabId);
    expect(
      await b.call('browser_webmcp_call', {
        taskId: taskB.id,
        tabId: tabB.tabId,
        toolId: readB.id,
        arguments: {},
      }),
    ).toMatchObject({ status: 'completed', value: { title: 'B data' } });
    // A tab owned by the replaced pairing is not usable through the new one.
    expect(
      await b.call('browser_webmcp_call', {
        taskId: taskB.id,
        tabId: tabA.tabId,
        toolId: readB.id,
        arguments: {},
      }),
    ).toMatchObject({ code: expect.stringMatching(/NOT_OWNED|NOT_FOUND/) });
    const overview = await openSettings(panel);
    const gatewayCard = overview.getByLabel(`Gateway ${portB}`, {
      exact: true,
    });
    await expect(
      gatewayCard.locator('[data-agent="claude"] .agent-glyph'),
    ).toBeVisible();
    await expect(
      gatewayCard.getByText('Connected to Claude Code'),
    ).toBeVisible();
    const stats = gatewayCard.getByLabel('Claude Code #1');
    await expect(stats.locator('dd').nth(1)).toHaveText('2');
    await expect(stats.locator('dd').last()).not.toHaveText('0');
    const before = Number(await stats.locator('dd').first().innerText());
    await expect(
      overview.getByRole('button', { name: 'Run diagnostics' }),
    ).toHaveCount(0);
    await expect(overview.getByLabel('Diagnostic results')).toContainText(
      'Authenticated',
    );
    await expect(stats.locator('dd').first()).toHaveText(String(before));
    await b.call('browser_task_list', {});
    await expect(stats.locator('dd').first()).toHaveText(String(before + 1));
    buddy = new TestMcpClient(fileB, 'workbuddy');
    await buddy.initialize('CodeBuddy');
    const buddyStats = gatewayCard.getByLabel('WorkBuddy #2');
    await expect(buddyStats.locator('dd').first()).toHaveText('0');
    await expect(
      buddyStats.locator('[data-agent="workbuddy"] img'),
    ).toHaveJSProperty('naturalWidth', 128);
    await expect(buddyStats).toContainText('Idle');
    await buddy.call('browser_status', {});
    await expect(
      gatewayCard.getByText('Connected to Claude Code'),
    ).toBeVisible();
    const buddyTask = parse(
      TaskResultSchema,
      await buddy.call('browser_task_create', { title: 'WorkBuddy task' }),
    ).task;
    expect(buddyTask.owner.client.type).toBe('workbuddy');
    await expect(
      panel.locator(`#task-${buddyTask.id} [data-agent="workbuddy"] img`),
    ).toHaveAttribute('src', /workbuddy\.png$/);
    await expect(buddyStats.locator('dd').first()).toHaveText('1');
    await expect(stats.locator('dd').first()).toHaveText(String(before + 1));
    await expect(gatewayCard.getByText('Gateway connected')).toBeVisible();
    expect((await snapshot()).connections[0]?.owners).toEqual(
      expect.arrayContaining([
        taskB.owner.connectionId,
        buddyTask.owner.connectionId,
      ]),
    );
    await expect(panel.locator('#task-' + taskB.id)).toContainText('RUNNING');
    await gatewayCard.screenshot({
      path: test.info().outputPath('online-agents.png'),
    });
    await b.call('browser_task_list', {});
    await expect(stats.locator('dd').first()).toHaveText(String(before + 2));
    await expect(buddyStats.locator('dd').first()).toHaveText('1');
    await buddy.close();
    await expect(buddyStats).toHaveCount(0);
    await expect(
      gatewayCard.getByText('Connected to Claude Code'),
    ).toBeVisible();
    expect(
      await b.call('browser_task_get', { taskId: taskB.id }),
    ).toMatchObject({ task: { state: { status: 'RUNNING' } } });
    await closeSettings(panel);
    // The derived owner survives a worker restart; the replaced one stays gone.
    const debug = await context.newCDPSession(panel);
    let versionId: string | undefined;
    let stopped = false;
    debug.on('ServiceWorker.workerVersionUpdated', (event: unknown) => {
      const versions = parse(JsonObjectSchema, event)['versions'];
      if (!Array.isArray(versions)) return;
      for (const raw of versions) {
        const value = parse(JsonObjectSchema, raw);
        if (
          value['scriptURL'] === worker.url() &&
          typeof value['versionId'] === 'string'
        ) {
          versionId = value['versionId'];
          if (value['runningStatus'] === 'stopped') stopped = true;
        }
      }
    });
    await debug.send('ServiceWorker.enable');
    await expect.poll(() => versionId).toBeTruthy();
    if (!versionId) throw new Error('No worker');
    await debug.send('ServiceWorker.stopWorker', { versionId });
    await expect.poll(() => stopped).toBe(true);
    await snapshot();
    await expect
      .poll(
        async () =>
          JSON.stringify(
            await b.call('browser_task_get', { taskId: taskB.id }),
          ),
        { timeout: 15000 },
      )
      .toContain(taskB.owner.connectionId);
    // Restart does not resurrect the replaced owner's authority.
    expect(
      await b.call('browser_task_get', { taskId: taskA.id }),
    ).toMatchObject({ code: 'TASK_NOT_OWNED' });
    await expect(cardA).toContainText('PAUSED');
    // The current owner can reconnect, and still only owns its own Task.
    let settings = await openSettings(panel);
    await settings
      .getByLabel(`Gateway ${portB}`, { exact: true })
      .getByRole('button', { name: 'Reconnect Gateway', exact: true })
      .click();
    // Settings stays open in its own page; surface the panel before driving it.
    await panel.bringToFront();
    const target = (await snapshot()).connections.find(
      (item) => item.port === portB,
    )?.connection;
    if (!target) throw new Error('No current owner');
    expect(target.connectionId).toBe(taskB.owner.connectionId);
    await panel.setViewportSize({ width: 440, height: 900 });
    await panel.bringToFront();
    settings = await openSettings(panel);
    await settings
      .getByRole('region', { name: 'Gateway', exact: true })
      .screenshot({ path: test.info().outputPath('gateways.png') });
    // Removing the sole pairing pauses its Tasks and clears the connection.
    settings = await openSettings(panel);
    await expect(settings.locator('.gateway-facts')).toBeVisible();
    await expect(
      settings.getByText('Connection details', { exact: true }),
    ).toHaveCount(0);
    await expect(settings.getByText('Try your first task')).toHaveCount(0);
    await settings
      .getByLabel(`Gateway ${portB}`, { exact: true })
      .getByRole('button', { name: 'Remove pairing', exact: true })
      .click();
    await settings
      .getByRole('button', { name: 'Confirm remove pairing', exact: true })
      .click();
    await expect(
      settings.getByLabel(`Gateway ${portB}`, { exact: true }),
    ).toHaveCount(0);
    await panel.bringToFront();
    await expect(cardA).toContainText('PAUSED');
    expect((await snapshot()).connections).toHaveLength(0);
    // The Task owned by the removed pairing stays inspectable and is never
    // silently re-adopted by a later pairing.
    await showTaskDetails(cardA, 'Tabs');
    await expect(cardA).toContainText('Pages');
    await debug.detach();
  } finally {
    await buddy?.close();
    await first?.close();
    await second?.close();
    await context.close();
    await new Promise<void>((resolve, reject) =>
      fixture.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  }
}

test('one paired Gateway replaces its predecessor without inheriting its Tasks', async () => {
  await singleGateway();
});

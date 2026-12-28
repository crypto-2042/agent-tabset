import { showTaskDetails, pairByFile, setDebugMode } from './panel-helpers.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import { DEV_MARKET_WITH_POPUP_PERMISSION } from './marketplace-build.js';
import { createServer } from 'node:http';
import { createServer as createPortServer } from 'node:net';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import {
  parse,
  safeParse,
  JsonObjectSchema,
  PanelReadResponseSchema,
  TaskCreateResultSchema,
  TaskResultSchema,
  TabOpenResultSchema,
  TabResultSchema,
  ToolListResultSchema,
  TraceListSchema,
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

async function verticalSlice() {
  test.setTimeout(90000);
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-vertical-'));
  const html = await readFile('fixtures/native-webmcp/index.html');
  const script = await readFile('fixtures/native-webmcp/dist/fixture.js');
  const fixture = createServer((request, response) => {
    response.setHeader(
      'Content-Type',
      request.url === '/fixture.js' ? 'application/javascript' : 'text/html',
    );
    response.end(
      request.url === '/plain'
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
  const extensionPath = resolve(DEV_MARKET_WITH_POPUP_PERMISSION);
  const context = await chromium.launchPersistentContext(
    join(directory, 'profile'),
    {
      executablePath: testBrowserExecutable(),
      headless: true,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--enable-features=WebMCPTesting',
        '--enable-blink-features=WebMCP',
      ],
    },
  );
  let client: TestMcpClient | undefined;
  let second: TestMcpClient | undefined;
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
    await mcp.initialize('claude-code');
    let panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await pairByFile(panel, config);
    await setDebugMode(panel);
    await expect
      .poll(
        async () => JSON.stringify(await mcp.call('browser_task_list', {})),
        { timeout: 15000 },
      )
      .toBe('{"tasks":[]}');
    const task = parse(
      TaskResultSchema,
      await mcp.call('browser_task_create', { title: 'Native fixture task' }),
    ).task;
    const opened = parse(
      TabResultSchema,
      await mcp.call('browser_tab_open', {
        taskId: task.id,
        url: origin,
        discover: false,
      }),
    ).tab;
    await expect
      .poll(() => context.pages().find((page) => page.url() === `${origin}/`))
      .toBeTruthy();
    const page = context.pages().find((page) => page.url() === `${origin}/`);
    if (!page) throw new Error('Fixture tab missing');
    await expect(page.locator('#status')).toHaveText(
      /^(Native tools registered for \/|原生工具已注册)$/,
    );
    await expect(
      panel.getByRole('heading', { name: 'Native fixture task' }),
    ).toBeVisible();
    expect(
      await mcp.call('browser_webmcp_discover', {
        taskId: task.id,
        tabId: opened.tabId,
      }),
    ).toMatchObject({ code: 'HOST_PERMISSION_REQUIRED' });
    expect(
      await worker.evaluate(
        `chrome.action.getBadgeText({tabId: ${opened.tabId}})`,
      ),
    ).toBe('');
    await showTaskDetails(panel.locator(`#task-${task.id}`), 'Tabs');
    const siteAccess = panel.getByLabel(`Site access ${opened.tabId}`, {
      exact: true,
    });
    await siteAccess
      .getByRole('button', { name: 'Review site access', exact: true })
      .click();
    await expect(siteAccess).toContainText('all ports');
    // Seed the user's grant through Chrome's own settings API. The production
    // permissions.request button still activates the declared optional host.
    const manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
    );
    await manager.close();
    await siteAccess
      .getByRole('button', { name: 'Grant reviewed site access', exact: true })
      .click();
    await expect(siteAccess).toHaveCount(0);
    await expect
      .poll(
        async () =>
          JSON.stringify(
            await mcp.call('browser_webmcp_discover', {
              taskId: task.id,
              tabId: opened.tabId,
            }),
          ),
        { timeout: 10000 },
      )
      .toContain('read_value');
    const tools = parse(
      ToolListResultSchema,
      await mcp.call('browser_webmcp_discover', {
        taskId: task.id,
        tabId: opened.tabId,
      }),
    ).tools;
    // A normal tab outside the task can preview tools with the existing grant.
    const preview = await context.newPage();
    await preview.goto(origin + '/?preview');
    await preview.bringToFront();
    const badge = () =>
      worker.evaluate(
        'chrome.tabs.query({active:true,currentWindow:true}).then(([tab]) => chrome.action.getBadgeText({tabId:tab.id}))',
      );
    await expect.poll(badge).toBe(String(tools.length));
    await preview.goto(origin + '/plain');
    await expect.poll(badge).toBe('');
    await preview.close();
    let read = tools.find((tool) => tool.name === 'read_value');
    const dangerous = tools.find((tool) => tool.name === 'dangerous_action');
    const write = tools.find((tool) => tool.name === 'write_value');
    if (!read || !dangerous || !write) throw new Error('Native tools missing');
    await panel.bringToFront();
    const isActive = () =>
      worker.evaluate(`chrome.tabs.get(${opened.tabId}).then(t=>t.active)`);
    expect(await isActive()).toBe(false);
    expect(read.annotations?.readOnlyHint).toBe(true);
    expect(read.id).toMatch(/:READ$/);
    expect(write.id).toMatch(/:WRITE$/);
    if (dangerous.annotations?.consequentialHint)
      expect(dangerous.id).toMatch(/:CONSEQUENTIAL$/);
    // Chrome added consequentialHint in 154. Older engines expose no hint.
    expect(dangerous.annotations?.consequentialHint).toBe(
      test.info().project.metadata['chromeMajor'] !== 150,
    );
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: read.id,
        arguments: {},
      }),
    ).toEqual({ status: 'completed', value: '{"value":42}' });
    expect(await isActive()).toBe(false);
    // Consequential and write native tools execute directly once site access is granted.
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: dangerous.id,
        arguments: {},
      }),
    ).toMatchObject({ status: 'completed' });
    expect(await isActive()).toBe(true);
    await expect(page.locator('#value')).toHaveText('-1');
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: write.id,
        arguments: { value: 42 },
      }),
    ).toMatchObject({ status: 'completed' });
    await expect(page.locator('#value')).toHaveText('42');

    // A second owner must finish a real tool call before the first callback is released.
    second = new TestMcpClient(config, 'workbuddy');
    await second.initialize('CodeBuddy');
    const barrier = tools.find((tool) => tool.name === 'wait_for_release');
    if (!barrier) throw new Error('No native barrier tool');
    const taskCard = panel.locator(`#task-${task.id}`);
    expect(task).not.toHaveProperty('plan');
    expect(
      await mcp.call('browser_task_set_next_step', {
        taskId: task.id,
        nextStep: '  Wait for the fixture result  ',
      }),
    ).toMatchObject({ task: { nextStep: 'Wait for the fixture result' } });
    await expect(
      taskCard.getByText('Wait for the fixture result'),
    ).toBeVisible();
    const heldNative = mcp.call('browser_webmcp_call', {
      taskId: task.id,
      tabId: opened.tabId,
      toolId: barrier.id,
      arguments: {},
    });
    await expect(page.locator('html')).toHaveAttribute(
      'data-native-waiting',
      'yes',
    );
    const progress = taskCard.getByLabel('Current browser activity');
    await expect(progress).toContainText('Calling tool');
    expect(
      await mcp.call('browser_task_set_next_step', {
        taskId: task.id,
        nextStep: 'Compare with the second page',
      }),
    ).toMatchObject({ task: { nextStep: 'Compare with the second page' } });
    await expect(
      taskCard.getByText('Compare with the second page'),
    ).toBeVisible();
    await expect(progress).toContainText('Calling tool');
    const concurrentTask = parse(
      TaskResultSchema,
      await second.call('browser_task_create', {
        title: 'Concurrent native task',
      }),
    ).task;
    const concurrentTab = parse(
      TabOpenResultSchema,
      await second.call('browser_tab_open', {
        taskId: concurrentTask.id,
        url: `${origin}/?parallel`,
      }),
    );
    expect(
      await worker.evaluate(
        `chrome.tabs.get(${concurrentTab.tab.tabId}).then(tab => chrome.tabGroups.get(tab.groupId))`,
      ),
    ).toMatchObject({ title: 'WorkBuddy 2' });
    const concurrentRead = concurrentTab.discovery?.tools.find(
      (tool) => tool.name === 'read_value',
    );
    if (!concurrentRead) throw new Error('No concurrent read tool');
    expect(
      await second.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: barrier.id,
        arguments: {},
      }),
    ).toMatchObject({ code: 'TASK_NOT_OWNED' });
    expect(
      await second.call('browser_webmcp_call', {
        taskId: concurrentTask.id,
        tabId: opened.tabId,
        toolId: barrier.id,
        arguments: {},
      }),
    ).toMatchObject({ code: 'TAB_NOT_OWNED' });
    const parallelRead = second.call('browser_webmcp_call', {
      taskId: concurrentTask.id,
      tabId: concurrentTab.tab.tabId,
      toolId: concurrentRead.id,
      arguments: {},
    });
    expect(
      await worker.evaluate(
        'chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => tab?.id)',
      ),
    ).toBe(opened.tabId);
    expect(await parallelRead).toMatchObject({ status: 'completed' });
    await expect(progress).toContainText('Calling tool');
    await page
      .locator('html')
      .evaluate((element) =>
        element.setAttribute('data-native-release', 'yes'),
      );
    expect(await heldNative).toMatchObject({ status: 'completed' });
    await expect(progress).toHaveCount(0);
    expect(
      parse(
        TaskResultSchema,
        await mcp.call('browser_task_set_next_step', {
          taskId: task.id,
          nextStep: null,
        }),
      ).task,
    ).not.toHaveProperty('nextStep');
    await expect(
      taskCard.getByText('Compare with the second page'),
    ).toHaveCount(0);
    await second.call('browser_task_complete', { taskId: concurrentTask.id });
    await second.close();
    await panel.getByRole('button', { name: 'View finished task' }).click();
    const doneCard = panel.locator(`#task-${concurrentTask.id}`);
    await expect(doneCard.getByLabel('Execution steps')).toBeVisible();
    await expect(
      doneCard.locator('.task-steps > li[data-outcome] .step-result'),
    ).toHaveText('Succeeded');
    await expect(doneCard.locator('.page-steps')).toHaveCount(0);
    await expect(doneCard.getByLabel('Task pages')).toHaveCount(0);
    await expect(
      doneCard.getByRole('button', { name: 'Resume', exact: true }),
    ).toHaveCount(0);
    await panel.getByRole('tab', { name: /^Active \(/ }).click();

    // Pausing cancels an in-flight native call before executeTool runs.
    await page.evaluate(`(() => {
      const context = document.modelContext; const original = context.getTools.bind(context);
      globalThis.restoreFixtureDiscovery = () => { context.getTools = original; };
      context.getTools = async () => { document.documentElement.dataset.nativePreparing = 'yes'; await new Promise(resolve => setTimeout(resolve, 1500)); document.documentElement.dataset.nativePrepared = 'yes'; return original(); };
    })()`);
    const delayedNative = mcp.call('browser_webmcp_call', {
      taskId: task.id,
      tabId: opened.tabId,
      toolId: dangerous.id,
      arguments: {},
    });
    await expect(page.locator('html')).toHaveAttribute(
      'data-native-preparing',
      'yes',
    );
    await mcp.call('browser_task_pause', { taskId: task.id });
    expect(await delayedNative).toMatchObject({ code: 'REQUEST_CANCELLED' });
    await expect(page.locator('html')).toHaveAttribute(
      'data-native-prepared',
      'yes',
    );
    await expect(page.locator('#value')).toHaveText('42');
    await page.evaluate('globalThis.restoreFixtureDiscovery()');

    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: read.id,
        arguments: {},
      }),
    ).toMatchObject({ code: 'TASK_PAUSED' });
    await panel.bringToFront();
    await expect(taskCard.getByText('Paused', { exact: true })).toBeVisible();
    await expect(
      taskCard.getByRole('button', { name: 'Resume', exact: true }),
    ).toHaveCount(0);
    expect(
      await mcp.call('browser_task_resume', { taskId: task.id }),
    ).toMatchObject({ task: { state: { status: 'RUNNING' } } });
    await expect(taskCard).toContainText('Waiting for browser activity');
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: read.id,
        arguments: {},
      }),
    ).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
    read = parse(
      ToolListResultSchema,
      await mcp.call('browser_webmcp_discover', {
        taskId: task.id,
        tabId: opened.tabId,
      }),
    ).tools.find((tool) => tool.name === 'read_value');
    if (!read) throw new Error('Missing resumed native tool');

    await showTaskDetails(taskCard, 'Activity');
    await expect(
      taskCard.getByRole('button', { name: 'Load older activity' }),
    ).toHaveCount(0);
    const taskActivity = taskCard.getByLabel('Activity', { exact: true });
    await expect(taskActivity).toContainText('read_value');
    await expect(taskActivity).toContainText('completed');
    await panel.close();
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: read.id,
        arguments: {},
      }),
    ).toEqual({ status: 'completed', value: '{"value":42}' });
    panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);

    // Stop only the worker, retaining the live browser session and Task tabs.
    const debug = await context.newCDPSession(panel);
    let versionId: string | undefined;
    let workerStopped = false;
    let workerRestarted = false;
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
          if (version['runningStatus'] === 'stopped') workerStopped = true;
          if (workerStopped && version['runningStatus'] === 'running')
            workerRestarted = true;
        }
      }
    });
    await debug.send('ServiceWorker.enable');
    await expect.poll(() => versionId).toBeTruthy();
    if (!versionId) throw new Error('Worker version not found');
    await debug.send('ServiceWorker.stopWorker', { versionId });
    await expect.poll(() => workerStopped).toBe(true);
    await panel.evaluate(
      `chrome.runtime.sendMessage({ method: 'panel.snapshot' })`,
    );
    await expect.poll(() => workerRestarted).toBe(true);
    worker =
      context
        .serviceWorkers()
        .find((item) => item.url().includes(extensionId)) ?? worker;
    await debug.detach();
    await expect
      .poll(
        async () => {
          const value = safeParse(
            TaskResultSchema,
            await mcp.call('browser_task_get', { taskId: task.id }),
          );
          return value.success
            ? value.output.task.state.status
            : 'disconnected';
        },
        { timeout: 15000 },
      )
      .toBe('RUNNING');
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: read.id,
        arguments: {},
      }),
    ).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
    const beforeNavigation = read.id;
    await page.reload();
    await expect(page.locator('#status')).toHaveText(
      /^(Native tools registered for \/|原生工具已注册)$/,
    );
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: beforeNavigation,
        arguments: {},
      }),
    ).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
    read = parse(
      ToolListResultSchema,
      await mcp.call('browser_webmcp_discover', {
        taskId: task.id,
        tabId: opened.tabId,
      }),
    ).tools.find((tool) => tool.name === 'read_value');
    if (!read) throw new Error('Missing rediscovered native tool');
    expect(read.id).not.toBe(beforeNavigation);
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: read.id,
        arguments: {},
      }),
    ).toEqual({ status: 'completed', value: '{"value":42}' });

    const otherTask = parse(
      TaskResultSchema,
      await mcp.call('browser_task_create', { title: 'Independent task' }),
    ).task;
    const otherTab = parse(
      TabOpenResultSchema,
      await mcp.call('browser_tab_open', {
        taskId: otherTask.id,
        url: `${origin}/plain`,
      }),
    ).tab;
    await expect
      .poll(() =>
        context.pages().some((page) => page.url() === `${origin}/plain`),
      )
      .toBe(true);
    const otherPage = context
      .pages()
      .find((page) => page.url() === `${origin}/plain`);
    if (otherPage) await otherPage.waitForLoadState();
    const groups: unknown = await worker.evaluate(
      `Promise.all([${opened.tabId},${otherTab.tabId}].map(id => chrome.tabs.get(id).then(tab => tab.groupId)))`,
    );
    expect(Array.isArray(groups) && groups[0] !== groups[1]).toBe(true);
    expect(
      await mcp.call('browser_webmcp_discover', {
        taskId: task.id,
        tabId: otherTab.tabId,
      }),
    ).toMatchObject({ code: 'TAB_NOT_OWNED' });
    expect(
      await mcp.call('browser_webmcp_discover', {
        taskId: otherTask.id,
        tabId: otherTab.tabId,
      }),
      // Chrome 155 with WebMCP exposes the context object even on a page that registers
      // no tools, so the inspected outcome is NO_TOOLS rather than UNSUPPORTED_SITE.
    ).toMatchObject({ tools: [], reason: 'NO_TOOLS' });
    const group: unknown = await worker.evaluate(
      `chrome.tabs.get(${opened.tabId}).then(tab => chrome.tabGroups.get(tab.groupId))`,
    );
    expect(group).toMatchObject({ title: 'Claude 1' });
    await page.close();
    await expect
      .poll(
        async () =>
          parse(
            TaskResultSchema,
            await mcp.call('browser_task_get', { taskId: task.id }),
          ).task.state.status,
      )
      .toBe('PAUSED');
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: opened.tabId,
        toolId: read.id,
        arguments: {},
      }),
    ).toMatchObject({ code: 'TASK_PAUSED' });
    const pausedCard = panel.locator(`#task-${task.id}`);
    await expect(pausedCard.getByText('Paused', { exact: true })).toBeVisible();
    await expect(
      pausedCard.getByRole('button', { name: 'Resume', exact: true }),
    ).toHaveCount(0);
    expect(
      await mcp.call('browser_task_resume', { taskId: task.id }),
    ).toMatchObject({ code: 'INVALID_TASK_TRANSITION' });
    expect(
      parse(
        TaskResultSchema,
        await mcp.call('browser_task_get', { taskId: otherTask.id }),
      ).task.state.status,
    ).toBe('RUNNING');
    expect(
      await mcp.call('browser_task_complete', { taskId: otherTask.id }),
    ).toMatchObject({ task: { state: { status: 'COMPLETED' } } });
    expect(otherPage?.isClosed()).toBe(false);
    expect(
      await mcp.call('browser_tab_open', { taskId: otherTask.id, url: origin }),
    ).toMatchObject({ code: 'TASK_COMPLETED' });
    const nextStep = 'Continue the original page';
    expect(
      await mcp.call('browser_task_resume', { taskId: otherTask.id, nextStep }),
    ).toMatchObject({
      task: { id: otherTask.id, nextStep, state: { status: 'RUNNING' } },
    });
    expect(
      await mcp.call('browser_tab_list', { taskId: otherTask.id }),
    ).toMatchObject({ tabs: [{ tabId: otherTab.tabId }] });
    expect(
      await worker.evaluate(
        `chrome.tabs.get(${otherTab.tabId}).then(t=>t.groupId)`,
      ),
    ).toBe(Array.isArray(groups) && groups[1]);
    expect(
      await mcp.call('browser_task_complete', { taskId: otherTask.id }),
    ).toMatchObject({ task: { state: { status: 'COMPLETED' } } });

    // One-call acquisition: create the workspace at a URL and receive its tools.
    const fast = parse(
      TaskCreateResultSchema,
      await mcp.call('browser_task_create', {
        title: 'One-call fast path',
        url: origin,
      }),
    );
    expect(fast.task.title).toBe('One-call fast path');
    expect(
      await worker.evaluate(
        `chrome.tabs.get(${fast.tab?.tabId}).then(tab => chrome.tabGroups.get(tab.groupId))`,
      ),
    ).toMatchObject({ title: 'Claude 1' });
    expect(fast.tab?.url).toBe(origin);
    expect(fast.discovery?.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['read_value', 'write_value']),
    );
    expect(fast.discovery?.reason).toBeUndefined();
    if (!fast.tab) throw new Error('Fast path tab missing');
    const writeTool = fast.discovery?.tools.find(
      (tool) => tool.name === 'write_value',
    );
    if (!writeTool) throw new Error('Missing write_value tool');
    expect(
      await mcp.call('browser_webmcp_call', {
        taskId: fast.task.id,
        tabId: fast.tab.tabId,
        toolId: writeTool.id,
        arguments: { value: 7 },
      }),
    ).toMatchObject({ status: 'completed' });

    // Seed valid historical entries, then exercise the real bounded append path.
    await worker.evaluate(`new Promise((resolve, reject) => {
      const request = indexedDB.open('agent-tabset');
      request.onerror = () => reject(new Error('IDB open failed'));
      request.onsuccess = () => {
        const database = request.result;
        const transaction = database.transaction('activity', 'readwrite');
        for (let index = 0; index < 205; index++) transaction.objectStore('activity').add({ id: crypto.randomUUID(), timestamp: Date.now(), type: 'TRANSPORT_ERROR' });
        transaction.oncomplete = () => { database.close(); resolve(null); };
        transaction.onerror = () => reject(new Error('IDB write failed'));
      };
    })`);
    await mcp.call('browser_task_create', { title: 'Retention check' });
    const history: unknown =
      await worker.evaluate(`new Promise((resolve, reject) => {
      const request = indexedDB.open('agent-tabset');
      request.onerror = () => reject(new Error('IDB open failed'));
      request.onsuccess = () => { const database = request.result; const all = database.transaction('activity').objectStore('activity').getAll(); all.onsuccess = () => { database.close(); resolve(all.result); }; all.onerror = () => reject(new Error('IDB read failed')); };
    })`);
    expect(parse(TraceListSchema, history)).toHaveLength(200);
    // Opening the panel after a long session must render the live task even
    // when the activity log fills multiple pages.
    const reopened = await context.newPage();
    await reopened.clock.setFixedTime(Date.now() + 10 * 60 * 1000);
    await reopened.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await expect(
      reopened.getByText('Gateway: connected', { exact: true }),
    ).toBeAttached();
    await expect(
      reopened.getByRole('heading', {
        name: 'One-call fast path',
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      reopened
        .locator(`#task-${fast.task.id}`)
        .getByRole('img', { name: 'Agent: Claude Code' }),
    ).toBeVisible();
    const fastCard = reopened.locator(`#task-${fast.task.id}`);
    await expect(fastCard).toContainText('Browser history incomplete');
    await expect(fastCard).toContainText('Waiting for browser activity');
    await expect(fastCard).not.toContainText('Browser idle');
    const first = parse(
      PanelReadResponseSchema,
      await reopened.evaluate(
        `chrome.runtime.sendMessage({ method: 'panel.read', section: 'activity' })`,
      ),
    );
    if (
      !first.ok ||
      first.page.section !== 'activity' ||
      !first.page.data.nextCursor
    )
      throw new Error('Expected a paginated activity response');
    expect(first.page.data.items).toHaveLength(50);
    expect(first.page.data.total).toBe(200);
    const next = parse(
      PanelReadResponseSchema,
      await reopened.evaluate(
        `chrome.runtime.sendMessage(${JSON.stringify({
          method: 'panel.read',
          section: 'activity',
          cursor: first.page.data.nextCursor,
        })})`,
      ),
    );
    if (!next.ok || next.page.section !== 'activity')
      throw new Error('Expected a second activity page');
    expect(next.page.data.items).toHaveLength(50);
    expect(next.page.data.items[0]?.id).not.toBe(first.page.data.items[0]?.id);
  } finally {
    await second?.close();
    await client?.close();
    await context.close();
    await new Promise<void>((resolve, reject) =>
      fixture.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  }
}

test('MCP → Task workspace → native WebMCP → pause on closure', async () => {
  await verticalSlice();
});

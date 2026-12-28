import { openSettings, pairByFile } from './panel-helpers.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import { startLoopbackMarketplace } from './marketplace-fixture.js';
import {
  DEV_MARKET_WITH_POPUP_PERMISSION,
  MARKETPLACE_LOOPBACK_PORT,
} from './marketplace-build.js';
import { createServer } from 'node:http';
import { createServer as createPortServer } from 'node:net';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import {
  parse,
  JsonObjectSchema,
  TabListResultSchema,
  TabOpenResultSchema,
  TaskCreateResultSchema,
  TaskResultSchema,
  ToolCallResultSchema,
  ToolListResultSchema,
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

test('multi-page plan: read A, fill and submit B in one Task', async () => {
  test.setTimeout(90000);
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-multi-page-'));
  const html = await readFile('fixtures/native-webmcp/index.html');
  const script = await readFile('fixtures/native-webmcp/dist/fixture.js');
  const fixture = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (pathname === '/b') {
      // Keep the first navigation uncommitted past the old discovery retry window.
      setTimeout(
        () =>
          response.writeHead(200, { 'Content-Type': 'text/html' }).end(html),
        2000,
      );
      return;
    }
    response.setHeader(
      'Content-Type',
      request.url === '/fixture.js' ? 'application/javascript' : 'text/html',
    );
    response.end(
      request.url === '/fixture.js'
        ? script
        : pathname === '/a'
          ? html
          : '<h1>No tools here</h1>',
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
  const launch = () =>
    chromium.launchPersistentContext(join(directory, 'profile'), {
      executablePath: testBrowserExecutable(),
      headless: true,
      ignoreDefaultArgs: ['--disable-popup-blocking'],
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--enable-features=WebMCPTesting',
        '--enable-blink-features=WebMCP',
      ],
    });
  const context = await launch();
  let client: TestMcpClient | undefined;
  let marketplace:
    Awaited<ReturnType<typeof startLoopbackMarketplace>> | undefined;
  try {
    verifyTestBrowser(context);
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    const popupSetting = () =>
      worker.evaluate(
        `chrome.contentSettings.popups.get({ primaryUrl: ${JSON.stringify(origin)} })`,
      );
    expect(await popupSetting()).toMatchObject({ setting: 'block' });
    const extensionId = new URL(worker.url()).hostname;
    const config = join(directory, 'gateway.json');
    await writeFile(
      config,
      JSON.stringify({
        extensionId,
        port: await freePort(),
        secret: 'c'.repeat(64),
      }),
      { mode: 0o600 },
    );
    client = new TestMcpClient(config);
    const mcp = client;
    await mcp.initialize('claude-code');

    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await pairByFile(panel, config);
    const options = await openSettings(panel);
    await options.getByRole('link', { name: 'Advanced' }).click();
    await options.getByLabel('Use a separate window for new AI tasks').click();
    await expect(
      options.getByLabel('Use a separate window for new AI tasks'),
    ).toBeChecked();
    await expect
      .poll(() => options.evaluate("chrome.storage.local.get('ai-window')"))
      .toMatchObject({ 'ai-window': true });
    await options.close();
    const home = await panel.evaluate(
      'chrome.windows.getCurrent().then(w=>w.id)',
    );
    const created = parse(
      TaskCreateResultSchema,
      await mcp.call('browser_task_create', {
        title: 'Move an order from A to B',
        description: 'Read the pending order, fill the form, then submit it.',
        plan: [
          'Read the order on page A',
          'Fill the order form on page B',
          'Submit the order on page B',
        ],
        url: `${origin}/a`,
      }),
    );
    expect(created.discovery?.reason).toBe('HOST_PERMISSION_REQUIRED');
    if (!created.tab) throw new Error('Missing source tab');
    const workspace = await worker.evaluate(
      `chrome.tabs.get(${created.tab.tabId}).then(t=>t.windowId)`,
    );
    expect(workspace).not.toBe(home);
    const card = panel.locator(`#task-${created.task.id}`);
    await expect(card.locator('.task-status')).toHaveText('Site access needed');
    const siteAccess = card.getByLabel(`Site access ${created.tab.tabId}`, {
      exact: true,
    });
    await expect(
      siteAccess.getByRole('button', { name: 'Review site access' }),
    ).toBeVisible();
    const manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
    );
    await card
      .getByRole('button', { name: 'Task details', exact: true })
      .click();
    await siteAccess
      .getByRole('button', { name: 'Review site access', exact: true })
      .click();
    await expect(
      siteAccess.getByLabel('Allow pop-ups for this site'),
    ).not.toBeChecked();
    await siteAccess.getByLabel('Allow pop-ups for this site').check();
    await siteAccess
      .getByRole('button', { name: 'Grant reviewed site access', exact: true })
      .click();
    await expect(siteAccess).toHaveCount(0);
    await expect.poll(popupSetting).toMatchObject({ setting: 'allow' });
    expect(
      await worker.evaluate(
        'chrome.contentSettings.popups.get({ primaryUrl: "https://unrelated.example" })',
      ),
    ).toMatchObject({ setting: 'block' });
    await manager.close();
    const compact = await mcp.call('browser_webmcp_discover', {
      taskId: created.task.id,
      tabId: created.tab.tabId,
      detail: 'compact',
    });
    expect(compact).toMatchObject({ tools: [{ name: 'read_order' }] });
    expect(JSON.stringify(compact)).not.toContain('inputSchema');
    const sourceTools = parse(
      ToolListResultSchema,
      await mcp.call('browser_webmcp_discover', {
        name: 'read_order',
        taskId: created.task.id,
        tabId: created.tab.tabId,
      }),
    ).tools;
    const readTool = sourceTools.find((tool) => tool.name === 'read_order');
    if (!readTool) throw new Error('Missing read_order');
    const read = parse(
      ToolCallResultSchema,
      await mcp.call('browser_webmcp_call', {
        taskId: created.task.id,
        tabId: readTool.tabId,
        toolId: readTool.id,
        arguments: {},
      }),
    );
    expect(read.status).toBe('completed');
    if (read.status !== 'completed') throw new Error('Read did not complete');
    // Native executeTool returns a JSON string; normalize it in the scenario.
    const value: unknown =
      typeof read.value === 'string' ? JSON.parse(read.value) : read.value;
    const order = parse(JsonObjectSchema, value);

    const opened = parse(
      TabOpenResultSchema,
      await mcp.call('browser_tab_open', {
        taskId: created.task.id,
        url: `${origin}/b`,
      }),
    );
    expect(opened.discovery?.reason).toBeUndefined();
    const fillTool = opened.discovery?.tools.find(
      (tool) => tool.name === 'fill_order',
    );
    const submitTool = opened.discovery?.tools.find(
      (tool) => tool.name === 'submit_order',
    );
    if (!fillTool || !submitTool) throw new Error('Missing B tools');
    expect(fillTool.tabId).toBe(opened.tab.tabId);
    expect(submitTool.tabId).toBe(opened.tab.tabId);

    const filled = parse(
      ToolCallResultSchema,
      await mcp.call('browser_webmcp_call', {
        taskId: created.task.id,
        tabId: opened.tab.tabId,
        toolId: fillTool.id,
        arguments: {
          orderId: order['orderId'],
          sku: order['sku'],
          quantity: order['quantity'],
          unitPrice: order['unitPrice'],
        },
      }),
    );
    expect(filled.status).toBe('completed');

    const submitted = parse(
      ToolCallResultSchema,
      await mcp.call('browser_webmcp_call', {
        taskId: created.task.id,
        tabId: opened.tab.tabId,
        toolId: submitTool.id,
        arguments: {},
      }),
    );
    expect(submitted.status).toBe('completed');
    if (submitted.status !== 'completed')
      throw new Error('Submit did not complete');
    const submittedValue: unknown =
      typeof submitted.value === 'string'
        ? JSON.parse(submitted.value)
        : submitted.value;
    expect(parse(JsonObjectSchema, submittedValue)).toMatchObject({
      submitted: true,
      orderId: 'ORD-1001',
    });

    const target = context.pages().find((page) => page.url() === `${origin}/b`);
    if (!target) throw new Error('Missing target page');
    await target.waitForLoadState();
    await expect(target.locator('#multi')).toContainText(origin + '/a');
    await expect(
      target.getByRole('button', { name: 'Copy prompt' }),
    ).toHaveCount(2);
    await expect(target.locator('#form')).toContainText('ORD-1001');
    await expect(target.locator('#result')).toHaveText('Submitted ORD-1001');

    await expect(card).toContainText('Move an order from A to B');
    await expect(card.locator('[data-agent="claude"]')).toHaveCount(1);
    const glyph = card.locator('[data-agent="claude"] img');
    await expect(glyph).toBeVisible();
    expect(
      await glyph.evaluate((image) => (image as HTMLImageElement).naturalWidth),
    ).toBeGreaterThan(0);
    await expect(card.locator('.task-meta')).toContainText('3 tools');
    await expect(card).toContainText('Read the order on page A');
    await expect(card).toContainText('Source page A');
    await expect(card).toContainText('Target page B');
    const steps = card.getByLabel('Execution steps', { exact: true });
    await expect(card.getByText('Save or restore workspace')).toHaveCount(0);
    await expect(card.getByLabel('Task pages').getByRole('button')).toHaveCount(
      0,
    );
    await expect(
      card.getByRole('button', { name: 'Pause', exact: true }),
    ).toHaveCount(0);
    await panel.setViewportSize({ width: 360, height: 860 });
    await card.screenshot({
      path: test.info().outputPath('task-expanded.png'),
    });
    await expect(steps).toContainText('Page 1');
    await expect(steps).toContainText('Page 2');
    const submit = steps
      .locator('.page-steps > li')
      .filter({ hasText: 'Submit order' });
    await expect(submit.locator('.step-result')).toHaveText('Succeeded');
    await expect(
      steps.locator('.task-steps > li').filter({ hasText: 'Submit order' }),
    ).toContainText('Page 2');
    await expect(steps.locator('.task-steps > li[data-outcome]')).toHaveCount(
      0,
    );
    await expect(steps).not.toContainText('submit_order');
    await expect(steps).not.toContainText('ORD-1001');
    await expect(card.getByLabel('Tools used', { exact: true })).toHaveCount(0);

    const completed = parse(
      TaskResultSchema,
      await mcp.call('browser_task_complete', {
        taskId: created.task.id,
        summary: 'Submitted the order on page B.',
      }),
    );
    expect(completed.task.state.status).toBe('COMPLETED');
    // Completed tasks keep discovered metadata for inspection; calls stay rejected.
    await panel.getByRole('button', { name: 'View finished task' }).click();
    await expect(
      panel.getByRole('tab', { name: /^Finished \(/ }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(
      card.getByRole('button', { name: 'Hide task details' }),
    ).toBeFocused();
    await expect(card).toContainText('Completed');
    await expect(
      card.getByRole('button', { name: 'Resume', exact: true }),
    ).toHaveCount(0);
    await expect(
      card.getByLabel('Plan', { exact: true }).getByRole('listitem'),
    ).toHaveCount(3);
    await expect(
      card.getByLabel('Task pages').getByRole('listitem'),
    ).toHaveCount(2);
    await expect(
      card.getByText('Read the pending order, fill the form, then submit it.'),
    ).toBeVisible();
    await expect(
      card.locator('.page-steps > li').filter({ hasText: 'Submit order' }),
    ).toHaveCount(1);
    await expect(
      card.getByLabel('Execution steps', { exact: true }),
    ).toBeVisible();
    await expect(
      card.getByLabel('Execution steps').locator('.page-steps > li').last(),
    ).toContainText('Submit order');
    const reopened = await context.newPage();
    await reopened.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await expect(
      reopened.getByRole('tab', { name: 'Finished (1)' }),
    ).toHaveAttribute('aria-selected', 'true');
    const finished = reopened.locator(`#task-${created.task.id}`);
    await expect(finished.getByLabel('Assistant summary')).toContainText(
      'Submitted the order on page B.',
    );
    await finished.getByRole('button', { name: 'Show task details' }).click();
    await expect(finished.getByText('Save or restore workspace')).toHaveCount(
      0,
    );
    await expect(finished.locator('.history-timeline')).toBeVisible();
    await expect(
      finished.getByLabel('Execution steps').locator('.page-steps > li').last(),
    ).toContainText('Submit order');
    await expect(finished.getByLabel('Task pages')).toContainText(
      'Target page B',
    );

    await reopened.setViewportSize({ width: 360, height: 860 });
    await reopened.emulateMedia({ colorScheme: 'dark' });
    await finished.screenshot({
      path: test.info().outputPath('task-finished-dark.png'),
    });

    // A follow-up resumes the existing group without a new task or tab.
    const originalGroup = await worker.evaluate(
      `chrome.tabs.get(${created.tab.tabId}).then(t=>t.groupId)`,
    );
    const nextStep = 'Recheck the pending order';
    expect(
      await mcp.call('browser_task_resume', {
        taskId: created.task.id,
        nextStep,
      }),
    ).toMatchObject({
      task: { id: created.task.id, nextStep, state: { status: 'RUNNING' } },
    });
    await expect(
      panel.getByRole('tab', { name: 'Active (1)' }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(card).toContainText(nextStep);
    await expect(card.getByLabel('Assistant summary')).toHaveCount(0);
    const existing = { taskId: created.task.id, tabId: created.tab.tabId };
    expect(
      await mcp.call('browser_webmcp_call', {
        ...existing,
        toolId: readTool.id,
        arguments: {},
      }),
    ).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
    const rediscovered = parse(
      ToolListResultSchema,
      await mcp.call('browser_webmcp_discover', existing),
    );
    const readAgain = rediscovered.tools.find((t) => t.name === 'read_order');
    if (!readAgain) throw new Error('Missing resumed order tool');
    expect(
      await mcp.call('browser_webmcp_call', {
        ...existing,
        toolId: readAgain.id,
        arguments: {},
      }),
    ).toMatchObject({ status: 'completed' });
    expect(
      await worker.evaluate(
        `chrome.tabs.get(${existing.tabId}).then(t=>t.groupId)`,
      ),
    ).toBe(originalGroup);
    await mcp.call('browser_task_complete', { taskId: created.task.id });
    const follow = parse(
      TaskCreateResultSchema,
      await mcp.call('browser_task_create', {
        title: 'Follow the new order tab',
        url: `${origin}/a?follow`,
      }),
    );
    if (!follow.tab) throw new Error('Missing second group');
    expect(
      await worker.evaluate(
        `chrome.tabs.get(${follow.tab.tabId}).then(t=>t.windowId)`,
      ),
    ).toBe(workspace);
    expect(
      await worker.evaluate(
        `chrome.tabs.get(${follow.tab.tabId}).then(t=>t.groupId)`,
      ),
    ).not.toBe(originalGroup);
    const openOrder = follow.discovery?.tools.find(
      (tool) => tool.name === 'open_order',
    );
    if (!openOrder) throw new Error('Missing open_order');
    const [destinationPage, openResult] = await Promise.all([
      context.waitForEvent('page', { timeout: 7000 }),
      mcp.call('browser_webmcp_call', {
        taskId: follow.task.id,
        tabId: openOrder.tabId,
        toolId: openOrder.id,
        arguments: {},
      }),
    ]);
    const followed = parse(ToolCallResultSchema, openResult);
    expect(followed.status).toBe('completed');
    if (followed.status !== 'completed')
      throw new Error('Open did not complete');
    expect(
      typeof followed.value === 'string'
        ? JSON.parse(followed.value)
        : followed.value,
    ).toEqual({ focused: true });
    expect(followed.openedTab).toMatchObject({ taskId: follow.task.id });
    const destination = followed.openedTab;
    if (!destination) throw new Error('Missing opened tab');
    const active = await worker.evaluate(
      'chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => tab?.id)',
    );
    expect(active).toBe(destination.tabId);
    const destinationUrl = `${origin}/b?order=ORD-1001`;
    await destinationPage.waitForURL(destinationUrl);
    await expect(destinationPage.locator('#status')).toHaveText(
      /^(Native tools registered for \/b|原生工具已注册)$/,
    );
    const discovered = parse(
      ToolListResultSchema,
      await mcp.call('browser_webmcp_discover', {
        taskId: follow.task.id,
        tabId: destination.tabId,
      }),
    );
    expect(discovered.tools.map((tool) => tool.name)).toContain(
      'read_order_form',
    );

    // A page that opens the tab after its tool result must still join the Task.
    const openLater = follow.discovery?.tools.find(
      (tool) => tool.name === 'open_order_later',
    );
    if (!openLater) throw new Error('Missing open_order_later');
    const [laterPage, laterResult] = await Promise.all([
      context.waitForEvent('page', { timeout: 7000 }),
      mcp.call('browser_webmcp_call', {
        taskId: follow.task.id,
        tabId: openLater.tabId,
        toolId: openLater.id,
        arguments: {},
      }),
    ]);
    expect(parse(ToolCallResultSchema, laterResult).status).toBe('completed');
    const knownTabIds = new Set([openOrder.tabId, destination.tabId]);
    let adoptedTabId: number | undefined;
    await expect
      .poll(
        async () => {
          const listed = parse(
            TabListResultSchema,
            await mcp.call('browser_tab_list', { taskId: follow.task.id }),
          );
          adoptedTabId = listed.tabs.find(
            (tab) => !knownTabIds.has(tab.tabId),
          )?.tabId;
          return adoptedTabId !== undefined;
        },
        { timeout: 10000 },
      )
      .toBe(true);
    if (adoptedTabId === undefined) throw new Error('Missing adopted tab');
    await laterPage.waitForURL(destinationUrl);
    const discoveredLater = parse(
      ToolListResultSchema,
      await mcp.call('browser_webmcp_discover', {
        taskId: follow.task.id,
        tabId: adoptedTabId,
      }),
    );
    const readLater = discoveredLater.tools.find(
      (tool) => tool.name === 'read_order_form',
    );
    if (!readLater) throw new Error('Missing adopted tab tool');
    const form = parse(
      ToolCallResultSchema,
      await mcp.call('browser_webmcp_call', {
        taskId: follow.task.id,
        tabId: adoptedTabId,
        toolId: readLater.id,
        arguments: {},
      }),
    );
    if (form.status !== 'completed')
      throw new Error('Form read did not complete');
    expect(
      typeof form.value === 'string' ? JSON.parse(form.value) : form.value,
    ).toEqual({ filled: null, submitted: null });
    // A user can put an existing, openerless tab in the group and remove it.
    const manualId = await worker.evaluate(`(async () => {
      const source = await chrome.tabs.get(${openOrder.tabId});
      const manual = await chrome.tabs.create({windowId: source.windowId, active: false, url: ${JSON.stringify(origin + '/b?manual')}});
      await chrome.tabs.group({tabIds: [manual.id], groupId: source.groupId});
      return manual.id;
    })()`);
    if (typeof manualId !== 'number') throw new Error('Missing manual tab');
    const manualListed = async () =>
      parse(
        TabListResultSchema,
        await mcp.call('browser_tab_list', { taskId: follow.task.id }),
      ).tabs.some(
        (tab) => tab.tabId === manualId && tab.url === origin + '/b?manual',
      );
    await expect.poll(manualListed).toBe(true);
    const manualTools = parse(
      ToolListResultSchema,
      await mcp.call('browser_webmcp_discover', {
        taskId: follow.task.id,
        tabId: manualId,
      }),
    );
    expect(manualTools.tools.map((tool) => tool.name)).toContain(
      'read_order_form',
    );
    await worker.evaluate(`chrome.tabs.ungroup(${manualId})`);
    await expect.poll(manualListed).toBe(false);
    await worker.evaluate(`chrome.tabs.remove(${manualId})`);
    // The panel reads the live projection, which must strip browser-only tab
    // fields (opener/pinned) before schema validation.
    await panel.getByRole('tab', { name: 'Active (1)' }).click();
    await expect(panel.locator(`#task-${follow.task.id}`)).toContainText(
      'Target page B',
    );
    await mcp.call('browser_tab_open', {
      taskId: follow.task.id,
      url: origin + '/plain',
    });
    const browse = panel.getByRole('button', { name: 'Browse adapters' });
    await expect(browse).toBeVisible();
    marketplace = await startLoopbackMarketplace([], MARKETPLACE_LOOPBACK_PORT);
    const [market] = await Promise.all([
      context.waitForEvent('page', { timeout: 7000 }),
      browse.click(),
    ]);
    await expect(market).toHaveURL(marketplace.origin + '/');
    await expect(market).toHaveTitle('Marketplace Fixture');
    expect(marketplace.requests).toEqual([]);
  } finally {
    await client?.close();
    await context.close();
    await marketplace?.close();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

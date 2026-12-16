import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import {
  JsonObjectSchema,
  serializeAdapterBundle,
  AdapterPackageSchema,
  parse,
  TaskCreateResultSchema,
  ToolListResultSchema,
  ToolCallResultSchema,
} from '../../packages/protocol/src/index.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import { DEV_MARKET_WITH_POPUP_PERMISSION } from './marketplace-build.js';
import { TestMcpClient } from './mcp-client.js';
import {
  openSettings,
  pairByFile,
  setDebugMode,
  closeSettings,
} from './panel-helpers.js';

if (process.env['AGENT_TABSET_LIVE'] === '1')
  for (const url of [
    'https://webmcp.com/',
    'https://developers.openai.com/',
    'https://github.com/microsoft/vscode',
  ]) {
    test('live WebMCP ' + url, async () => {
      test.setTimeout(75000);
      const dir = await mkdtemp(join(tmpdir(), 'ats-live-'));
      const extension = resolve(DEV_MARKET_WITH_POPUP_PERMISSION);
      const context = await chromium.launchPersistentContext(
        join(dir, 'profile'),
        {
          executablePath: testBrowserExecutable(),
          headless: true,
          ignoreDefaultArgs: ['--disable-popup-blocking'],
          args: [
            '--disable-extensions-except=' + extension,
            '--load-extension=' + extension,
            '--enable-features=WebMCPTesting',
            '--enable-blink-features=WebMCP',
          ],
        },
      );
      let client: TestMcpClient | undefined;
      try {
        verifyTestBrowser(context);
        const worker =
          context.serviceWorkers()[0] ??
          (await context.waitForEvent('serviceworker'));
        const id = new URL(worker.url()).hostname;
        const listener = createServer();
        await new Promise<void>((resolve) =>
          listener.listen(0, '127.0.0.1', resolve),
        );
        const address = listener.address();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
        if (!address || typeof address === 'string')
          throw new Error('Missing address');
        const config = join(dir, 'gateway.json');
        await writeFile(
          config,
          JSON.stringify({
            extensionId: id,
            port: address.port,
            secret: randomBytes(32).toString('hex'),
          }),
          { mode: 0o600 },
        );
        client = new TestMcpClient(config, 'codebuddy');
        const mcp = client;
        // CodeBuddy identifies itself with the server label.
        await mcp.initialize('agent-tabset');
        const panel = await context.newPage();
        await panel.goto('chrome-extension://' + id + '/sidepanel.html');
        await pairByFile(panel, config);
        const manager = await context.newPage();
        await manager.goto('chrome://extensions/?id=' + id);
        await manager.locator('extensions-manager').waitFor();
        const origin = new URL(url).origin;
        await manager.evaluate(
          `chrome.developerPrivate.addHostPermission('${id}','${origin}/*')`,
        );
        const github = origin === 'https://github.com';
        if (github) {
          await setDebugMode(panel);
          await manager.evaluate(
            `chrome.developerPrivate.updateExtensionConfiguration({extensionId:'${id}',userScriptsAccess:true})`,
          );
        }
        const settings = await openSettings(panel);
        expect(
          await settings.evaluate(
            `chrome.permissions.request({origins:['${origin}/*']})`,
          ),
        ).toBe(true);
        if (github) {
          await settings
            .getByRole('link', { name: 'Adapters', exact: true })
            .click();
          await settings
            .getByText('Import local adapter', { exact: true })
            .click();
          const manifest: unknown = JSON.parse(
            await readFile('fixtures/github/adapter.json', 'utf8'),
          );
          const pack = parse(AdapterPackageSchema, {
            manifest,
            source: await readFile('fixtures/github/index.js', 'utf8'),
          });
          await settings
            .getByLabel('Adapter package', { exact: true })
            .setInputFiles({
              name: 'github.json',
              mimeType: 'application/json',
              buffer: Buffer.from(serializeAdapterBundle(pack)),
            });
          await settings
            .getByRole('button', { name: 'Review adapter', exact: true })
            .click();
          await settings
            .getByRole('checkbox', { name: /Allow pop-ups and new tabs/ })
            .check();
          await settings
            .getByRole('button', { name: 'Install reviewed adapter' })
            .click();
          await expect(
            settings.getByLabel('Installed github-repository'),
          ).toContainText('Integrity: verified');
        }
        await closeSettings(panel);
        await manager.close();
        const { task, tab } = parse(
          TaskCreateResultSchema,
          await mcp.call('browser_task_create', {
            title: 'Public site ' + origin,
            url,
          }),
        );
        if (!tab) throw new Error('No tab');
        const page = context
          .pages()
          .find((p) => p.url().startsWith(origin + '/'));
        if (!page) throw new Error('Site navigation failed');
        await page.waitForLoadState('domcontentloaded');
        await expect(
          panel.locator('#task-' + task.id + ' .agent-icon img'),
        ).toHaveAttribute('src', /codebuddy\.svg$/);
        await expect
          .poll(() =>
            worker.evaluate(
              `chrome.tabs.get(${tab.tabId}).then(t=>chrome.tabGroups.get(t.groupId)).then(g=>g.title)`,
            ),
          )
          .toBe('CodeBuddy 1');
        const scope = { taskId: task.id, tabId: tab.tabId };
        const discover = async () => {
          const raw = await mcp.call('browser_webmcp_discover', scope);
          if (
            typeof raw === 'object' &&
            raw &&
            'code' in raw &&
            (raw.code === 'WEBMCP_UNAVAILABLE' ||
              raw.code === 'REQUEST_CANCELLED')
          )
            return { tools: [] };
          return parse(ToolListResultSchema, raw);
        };
        await expect
          .poll(async () => (await discover()).tools.length, {
            timeout: 15000,
            intervals: [500, 1000],
          })
          .toBeGreaterThan(0);
        const { tools } = await discover();
        console.log(
          origin,
          tools.map((t) => t.name),
        );
        const call = async (name: string) => {
          const tool = tools.find(
            (t) =>
              t.name === name && t.source === (github ? 'adapter' : 'native'),
          );
          if (!tool) throw new Error('Missing ' + name);
          const result = await mcp.call('browser_webmcp_call', {
            ...scope,
            toolId: tool.id,
            arguments: {},
          });
          expect(result).toMatchObject({ status: 'completed' });
          return parse(ToolCallResultSchema, result);
        };
        if (github) {
          expect(await call('read_repository')).toMatchObject({
            value: { name: 'microsoft/vscode' },
          });
          expect(await call('repository_api')).toMatchObject({
            value: {
              name: 'microsoft/vscode',
              defaultBranch: 'main',
              activeBranches: expect.any(Number),
            },
          });
          expect(await call('show_branches')).toMatchObject({
            value: { expanded: true },
          });
          expect(await call('open_issues_tab')).toMatchObject({
            value: { clicked: true },
          });
          await expect
            .poll(() => mcp.call('browser_tab_list', { taskId: task.id }))
            .toMatchObject({
              tabs: [{ tabId: tab.tabId }, { url: url + '/issues' }],
            });
        } else {
          const result =
            origin === 'https://webmcp.com'
              ? await call('get_benchmark_results')
              : await call('lookup_context');
          if (result.status !== 'completed')
            throw new Error('Expected native response');
          const value = parse(
            JsonObjectSchema,
            typeof result.value === 'string'
              ? JSON.parse(result.value)
              : result.value,
          );
          if (origin === 'https://webmcp.com')
            expect(value).toMatchObject({
              content: [
                { type: 'text', text: expect.stringContaining('board') },
              ],
            });
          else expect(value).toMatchObject({ ok: true, route: { href: '/' } });
        }
        expect(
          await mcp.call('browser_task_complete', { taskId: task.id }),
        ).toMatchObject({ task: { state: { status: 'COMPLETED' } } });
      } finally {
        await client?.close();
        await context.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

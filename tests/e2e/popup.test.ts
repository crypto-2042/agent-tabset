import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import { DEV_MARKET_TEST_EXTENSION } from './marketplace-build.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
test('popup keeps source labels readable with many tools', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'agent-tabset-popup-'));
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
    const taskId = crypto.randomUUID();
    const connectionId = crypto.randomUUID();
    const now = Date.now();
    const nativeTools = Array.from({ length: 12 }, (_, index) => ({
      id: `native:${index}`,
      taskId,
      tabId: 1,
      name: `read_${index}`,
      origin: 'https://example.test',
      inputSchema: {},
      source: 'native' as const,
      annotations: { readOnlyHint: true },
      discoveredAt: now,
    }));
    const scannedTools = nativeTools.map((tool) => ({
      name: tool.name,
      description: 'Read a value',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        consequentialHint: false,
        untrustedContentHint: false,
      },
    }));
    const adapterRevision = crypto.randomUUID();
    const adapterTools = Array.from({ length: 12 }, (_, index) => ({
      id: `adapter:${index}`,
      taskId,
      tabId: 1,
      name: `adapter_${index}`,
      origin: 'https://example.test',
      inputSchema: {},
      source: 'adapter' as const,
      adapterId: 'fixture-adapter',
      adapterRevision,
      packageDigest: 'a'.repeat(64),
      annotations: { readOnlyHint: true },
      discoveredAt: now,
    }));
    const live = {
      runtimeAttention: { source: 'runtime', available: true, issues: [] },
      connections: [],
      userScriptsAvailable: false,
      debugMode: false,
      allSitesAccess: false,
      paired: true,
      connection: 'connected',
      siteGrants: [],
      tasks: [
        {
          id: taskId,
          title: 'Many tools',
          owner: {
            connectionId,
            client: { type: 'claude-code', name: 'Claude Code' },
          },
          state: { status: 'RUNNING' },
          createdAt: now,
          updatedAt: now,
        },
      ],
      tabs: [
        {
          taskId,
          tabId: 1,
          groupId: 9,
          attachedAt: now,
          membership: 'attached',
        },
      ],
      tabDetails: [
        {
          tabId: 1,
          groupId: 9,
          windowId: 1,
          title: 'Example page',
          url: 'https://example.test/',
        },
      ],
      tools: [...nativeTools, ...adapterTools],
    };
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 380, height: 640 });
    await popup.addInitScript(
      ({ snapshot, scan, installed }) => {
        Reflect.set(globalThis, '__popupSnapshot', snapshot);
        Reflect.set(globalThis, '__popupScan', scan);
        Reflect.set(globalThis, '__popupAdapters', [installed]);
        Reflect.set(
          globalThis,
          '__popupTabUrl',
          'https://user:secret@example.test/path?token=private#fragment',
        );
        Object.defineProperty(navigator.clipboard, 'writeText', {
          value: (text: string) => {
            Reflect.set(globalThis, '__copiedPrompt', text);
            return Promise.resolve();
          },
        });
        const chromeApi: unknown = Reflect.get(globalThis, 'chrome');
        if (typeof chromeApi !== 'object' || chromeApi === null)
          throw new Error('Chrome missing');
        const tabs: unknown = Reflect.get(chromeApi, 'tabs');
        const runtime: unknown = Reflect.get(chromeApi, 'runtime');
        const scripting: unknown = Reflect.get(chromeApi, 'scripting');
        if (typeof tabs !== 'object' || tabs === null)
          throw new Error('Tabs missing');
        if (typeof runtime !== 'object' || runtime === null)
          throw new Error('Runtime missing');
        if (typeof scripting !== 'object' || scripting === null)
          throw new Error('Scripting missing');
        Object.defineProperty(scripting, 'executeScript', {
          value: () => {
            const result: unknown = Reflect.get(globalThis, '__popupScan');
            return Promise.resolve([{ result }]);
          },
        });
        Object.defineProperty(tabs, 'query', {
          value: (query: unknown) => {
            const current: unknown =
              typeof query === 'object' && query !== null
                ? Reflect.get(query, 'currentWindow')
                : false;
            // Exercise the fallback: the action-popup query can return no tab for
            // currentWindow even though lastFocusedWindow has the real page.
            return Promise.resolve(
              current
                ? []
                : [
                    {
                      id: 1,
                      windowId: 1,
                      title: 'Example page',
                      url: String(
                        Reflect.get(globalThis, '__popupTabUrl') ??
                          'https://example.test/',
                      ),
                    },
                  ],
            );
          },
        });
        Object.defineProperty(runtime, 'sendMessage', {
          value: (input: unknown) => {
            const method: unknown =
              typeof input === 'object' && input !== null
                ? Reflect.get(input, 'method')
                : undefined;
            const section: unknown =
              typeof input === 'object' && input !== null
                ? Reflect.get(input, 'section')
                : undefined;
            const data: unknown = Reflect.get(globalThis, '__popupSnapshot');
            const adapters: unknown = Reflect.get(
              globalThis,
              '__popupAdapters',
            );
            if (method === 'panel.read' && section === 'adapters') {
              return Promise.resolve({
                ok: true,
                page: {
                  section: 'adapters',
                  data: adapters,
                },
              });
            }
            return Promise.resolve(
              method === 'panel.read'
                ? {
                    ok: true,
                    page: {
                      section: 'live',
                      data,
                    },
                  }
                : { ok: false, error: { code: 'INVALID_ARGUMENT' } },
            );
          },
        });
      },
      {
        snapshot: live,
        installed: {
          manifest: {
            schemaVersion: 1,
            id: 'fixture-adapter',
            name: 'fixture-adapter',
            version: '1.0.0',
            matches: ['https://example.test/*'],
            excludeMatches: [],
            entry: 'index.js',
            tools: adapterTools.map(({ name }) => ({ name, risk: 'READ' })),
          },
          sourceDigest: 'b'.repeat(64),
          packageDigest: 'a'.repeat(64),
          revision: adapterRevision,
          enabled: true,
          installedAt: now,
          provenance: { kind: 'local-import' },
          integrity: 'verified',
        },
        scan: { ok: true, origin: 'https://example.test', tools: scannedTools },
      },
    );
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    // The toolbar popup must keep its fixed width when Chrome measures it;
    // a viewport-relative maximum collapses the real action popup.
    await popup.setViewportSize({ width: 300, height: 640 });
    expect(
      await popup.evaluate(() => document.body.getBoundingClientRect().width),
    ).toBe(380);
    await popup.setViewportSize({ width: 380, height: 640 });
    await expect(
      popup.getByRole('heading', { name: 'AgentTabset', exact: true }),
    ).toBeVisible();
    await expect(
      popup.getByRole('button', { name: 'Open side panel' }),
    ).toBeVisible();
    await expect(
      popup.getByRole('button', { name: 'Settings', exact: true }),
    ).toBeVisible();
    const headerActions = await popup
      .locator('.popup-actions button')
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute('aria-label')),
      );
    expect(headerActions).toEqual([
      'Refresh tools',
      'Open side panel',
      'Settings',
    ]);
    expect(
      await popup.locator('.popup-header').evaluate((header) => {
        const headerBox = header.getBoundingClientRect();
        const brandBox = header.querySelector('h1')?.getBoundingClientRect();
        const actionsBox = header
          .querySelector('.popup-actions')
          ?.getBoundingClientRect();
        return (
          !!brandBox &&
          !!actionsBox &&
          headerBox.height <= 64 &&
          brandBox.right <= actionsBox.left &&
          actionsBox.right <= headerBox.right
        );
      }),
    ).toBe(true);
    const overview = popup.getByRole('region', { name: 'Current page' });
    await expect(overview).toContainText('example.test');
    await expect(overview).not.toContainText('12 tools');
    await expect(overview).not.toContainText('Read a value');
    await expect(
      popup.getByRole('button', {
        name: 'Try the Playground with sample data',
      }),
    ).toBeVisible();
    await overview.getByText('Page prompt').click();
    const prompt = overview.getByRole('textbox');
    await expect(prompt).toBeEditable();
    await expect(prompt).toHaveValue(
      /^Use AgentTabset .*wait for my instructions/,
    );
    await expect(overview.locator('code')).toHaveText(
      'https://example.test/path',
    );
    await expect(overview).not.toContainText(
      /user:|secret|private=|#fragment|Read a value/,
    );
    await popup.screenshot({
      path: test.info().outputPath('popup-prompt.png'),
    });
    await prompt.fill('  ');
    await expect(
      overview.getByRole('button', { name: 'Copy prompt' }),
    ).toBeDisabled();
    await prompt.fill('Discover tools and wait.');
    await overview.getByRole('button', { name: 'Copy prompt' }).click();
    await expect(overview.getByRole('status')).toHaveText('Prompt copied');
    expect(
      await popup.evaluate((): unknown =>
        Reflect.get(globalThis, '__copiedPrompt'),
      ),
    ).toBe('Discover tools and wait.\nhttps://example.test/path');
    await overview.getByText('Page prompt').click();
    await expect(
      popup.getByRole('tab', { name: 'Native, 12 tools' }),
    ).toBeVisible();
    await expect(
      popup.getByRole('tab', { name: 'Market (1), 12 tools' }),
    ).toBeVisible();
    await expect(
      popup.getByRole('tab', { name: 'Native, 12 tools' }),
    ).toContainText('Native');
    await expect(
      popup.getByRole('tab', { name: 'Native, 12 tools' }),
    ).toContainText('12');
    const fits = await popup.evaluate(() => {
      const nav = document.querySelector('.popup-tabs');
      return (
        !!nav &&
        nav.scrollWidth <= nav.clientWidth &&
        Array.from(nav.querySelectorAll('.popup-tab-label')).every(
          (label) => label.scrollWidth <= label.clientWidth,
        )
      );
    });
    expect(fits).toBe(true);
    await popup.getByRole('tab', { name: 'Market (1), 12 tools' }).click();
    const fixtureGroup = popup.locator(
      'section[aria-label="Adapter fixture-adapter"]',
    );
    await expect(fixtureGroup).toBeVisible();
    await expect(
      fixtureGroup.getByText('12 discovered', { exact: true }),
    ).toBeVisible();
    await expect(
      fixtureGroup.getByText('adapter_0', { exact: true }),
    ).toBeVisible();
    await expect(
      fixtureGroup.getByText('Read-only', { exact: true }).first(),
    ).toHaveClass(/popup-risk-read/);
    await expect(popup.getByText('https://example.test')).toHaveCount(0);

    await popup.evaluate(() =>
      Reflect.set(globalThis, '__popupScan', {
        ok: false,
        code: 'WEBMCP_UNAVAILABLE',
      }),
    );
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await popup.getByRole('tab', { name: 'Native, 12 tools' }).click();
    await expect(
      popup.getByText('Previously discovered · this page could not be checked'),
    ).toBeVisible();

    await expect(overview).not.toContainText('Read a value');
    // Keep the issue descriptor cached while the active URL changes.
    const jiraTools = adapterTools.slice(0, 3);
    const jiraAdapter = {
      manifest: {
        schemaVersion: 2,
        id: 'fixture-adapter',
        name: 'Jira route fixture',
        version: '2.0.0',
        origin: 'https://example.test',
        entry: 'index.js',
        tools: jiraTools.map(({ name }, index) => ({
          name,
          risk: 'READ',
          ...(index === 2 ? { pathMatches: '^/browse/[^/]+$' } : {}),
        })),
      },
      sourceDigest: 'b'.repeat(64),
      packageDigest: 'a'.repeat(64),
      revision: adapterRevision,
      enabled: true,
      installedAt: now,
      provenance: { kind: 'local-import' },
      integrity: 'verified',
    };
    for (const [path, count] of [
      ['/browse/ABC-123', 3],
      ['/dashboard', 2],
    ] as const) {
      await popup.evaluate(
        ({ url, record, snapshot }) => {
          Reflect.set(globalThis, '__popupTabUrl', url);
          Reflect.set(globalThis, '__popupAdapters', [record]);
          Reflect.set(globalThis, '__popupSnapshot', snapshot);
        },
        {
          url: `https://example.test${path}`,
          record: jiraAdapter,
          snapshot: { ...live, tools: [...nativeTools, ...jiraTools] },
        },
      );
      await popup.getByRole('button', { name: 'Refresh tools' }).click();
      await popup
        .getByRole('tab', { name: `Market (1), ${count} tools` })
        .click();
      await expect(
        popup.getByLabel('Adapter Jira route fixture'),
      ).toContainText(`${count} discovered`);
      await expect(popup.getByText('adapter_2', { exact: true })).toHaveCount(
        count === 3 ? 1 : 0,
      );
    }
    // The same filter applies to static declarations with no cached tools.
    await popup.evaluate(
      (snapshot) => Reflect.set(globalThis, '__popupSnapshot', snapshot),
      {
        ...live,
        tools: nativeTools,
      },
    );
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await expect(popup.getByLabel('Adapter Jira route fixture')).toContainText(
      '2 declared',
    );
    await expect(popup.getByText('adapter_2', { exact: true })).toHaveCount(0);

    const emptyOwned = { ...live, tools: [] };
    await popup.evaluate((next) => {
      Reflect.set(globalThis, '__popupAdapters', []);
      Reflect.set(globalThis, '__popupSnapshot', next);
      Reflect.set(globalThis, '__popupScan', {
        ok: true,
        origin: 'https://example.test',
        tools: [],
      });
    }, emptyOwned);
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await expect(popup.getByText('No tools discovered yet')).toBeVisible();
    await expect(overview).not.toContainText('No matching tools found');

    const noTask = { ...live, tasks: [], tabs: [], tools: [] };
    await popup.evaluate(
      (next) => {
        Reflect.set(globalThis, '__popupSnapshot', next);
        Reflect.set(globalThis, '__popupScan', {
          ok: true,
          origin: 'https://example.test',
          tools: [],
        });
      },
      {
        ...noTask,
        marketplaces: [
          { origin: 'https://first.test', downloadEnabled: true },
          { origin: 'https://market.test', downloadEnabled: true },
        ],
      },
    );
    await worker.evaluate(
      `chrome.storage.local.set({'catalog:https://market.test':{schemaVersion:1,entries:[{kind:'adapter',status:'active',domains:['example.test'],title:'Example',detailPath:'/adapters/example/'}]}})`,
    );
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await expect(
      popup.getByText('No native WebMCP tools', { exact: true }),
    ).toBeVisible();
    await expect(
      popup.getByRole('button', { name: 'View suggested adapter · Example' }),
    ).toBeVisible();

    await expect(
      popup.getByText('https://market.test', { exact: true }),
    ).toBeVisible();
    await popup.evaluate(
      (scan) => {
        Reflect.set(globalThis, '__popupScan', scan);
      },
      { ok: true, origin: 'https://example.test', tools: scannedTools },
    );
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await expect(
      popup.getByText('Native tool preview · this page is outside a task'),
    ).toBeVisible();
    await expect(popup.getByText('read_0', { exact: true })).toBeVisible();
    const capabilities = popup.getByRole('tablist', {
      name: 'Tool source',
    });
    await expect(capabilities).toBeVisible();
    await expect(capabilities.locator('.popup-tab-count')).toHaveText([
      '12',
      '0',
    ]);

    // Unowned page with no native WebMCP tools, but multiple matching installed
    // marketplace adapters: popup switches to Third-party, groups tools by adapter,
    // shows unified name/description/risk-colored tags, and never executes adapter source.
    const githubAdapter = {
      manifest: {
        schemaVersion: 1,
        id: 'github-trending',
        name: 'GitHub Trending & Search',
        version: '1.0.0',
        matches: ['https://github.com/*'],
        excludeMatches: [],
        entry: 'index.js',
        tools: [
          { name: 'trending_repositories', risk: 'READ' },
          { name: 'search_repositories', risk: 'READ' },
        ],
      },
      sourceDigest: 'a'.repeat(64),
      packageDigest: 'b'.repeat(64),
      revision: crypto.randomUUID(),
      enabled: true,
      installedAt: now,
      provenance: {
        kind: 'marketplace',
        origin: 'https://market.example',
        packagePath: `/packages/github-trending/1.0.0/${'b'.repeat(64)}.json`,
      },
      integrity: 'verified',
      toolDescriptions: {
        trending_repositories:
          'List repositories currently trending on GitHub with star counts.',
        search_repositories:
          'Search public GitHub repositories using standard GitHub query syntax.',
      },
    };
    const githubIssuesAdapter = {
      manifest: {
        schemaVersion: 1,
        id: 'github-issues',
        name: 'GitHub Issues Helper',
        version: '1.2.0',
        matches: ['https://github.com/*'],
        excludeMatches: [],
        entry: 'index.js',
        tools: [
          {
            name: 'create_issue',
            risk: 'WRITE',
            description: 'Open a new issue on the current GitHub repository.',
          },
          { name: 'close_issue', risk: 'CONSEQUENTIAL' },
        ],
      },
      sourceDigest: 'c'.repeat(64),
      packageDigest: 'd'.repeat(64),
      revision: crypto.randomUUID(),
      enabled: true,
      installedAt: now,
      provenance: {
        kind: 'marketplace',
        origin: 'https://market.example',
        packagePath: `/packages/github-issues/1.2.0/${'d'.repeat(64)}.json`,
      },
      integrity: 'verified',
      toolDescriptions: {
        close_issue:
          'Close an existing GitHub issue and record a closing comment.',
      },
    };
    await popup.evaluate(
      ({ snapshot, adapters }) => {
        Reflect.set(globalThis, '__popupSnapshot', snapshot);
        Reflect.set(globalThis, '__popupTabUrl', 'https://github.com/trending');
        Reflect.set(globalThis, '__popupScan', {
          ok: true,
          origin: 'https://github.com',
          tools: [],
        });
        Reflect.set(globalThis, '__popupAdapters', adapters);
      },
      {
        snapshot: { ...noTask, userScriptsAvailable: true },
        adapters: [githubAdapter, githubIssuesAdapter],
      },
    );
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await expect(
      popup.getByRole('tab', { name: 'Market (2), 4 tools' }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(overview).toContainText('github.com');
    await expect(overview).not.toContainText(
      'List repositories currently trending',
    );
    await expect(capabilities.locator('.popup-tab-count')).toHaveText([
      '0',
      '4',
    ]);
    await expect(
      popup.getByText('Installed · waiting for task discovery.'),
    ).toHaveCount(2);
    await popup.screenshot({
      path: test.info().outputPath('popup-adapter-preview.png'),
    });

    await popup.evaluate(() => {
      localStorage.setItem('language', 'zh-CN');
      window.dispatchEvent(new Event('appearancechange'));
    });
    const translated = popup.getByRole('region', { name: '当前页面' });
    await expect(translated).toContainText('github.com');
    await translated.getByText('页面任务提示词').click();
    await expect(translated.getByRole('textbox')).toHaveValue(
      /^请用 AgentTabset/,
    );
    await expect(translated.locator('code')).toHaveText(
      'https://github.com/trending',
    );
    await translated.getByText('页面任务提示词').click();
    await popup.emulateMedia({ colorScheme: 'dark' });
    await popup.screenshot({ path: test.info().outputPath('popup-dark.png') });
    await popup.emulateMedia({ colorScheme: 'light' });
    await popup.evaluate(() => {
      localStorage.setItem('language', 'en');
      window.dispatchEvent(new Event('appearancechange'));
    });

    const trendingGroup = popup.locator(
      'section[aria-label="Adapter GitHub Trending & Search"]',
    );
    await expect(trendingGroup).toBeVisible();
    await expect(
      trendingGroup.getByText('v1.0.0', { exact: true }),
    ).toBeVisible();
    await expect(
      trendingGroup.getByText('2 declared', { exact: true }),
    ).toBeVisible();
    await expect(
      trendingGroup.getByText('trending_repositories', { exact: true }),
    ).toBeVisible();
    await expect(
      trendingGroup.getByText(
        'List repositories currently trending on GitHub with star counts.',
      ),
    ).toBeHidden();
    await trendingGroup
      .getByText('trending_repositories', { exact: true })
      .click();
    await expect(
      trendingGroup.getByText(
        'List repositories currently trending on GitHub with star counts.',
      ),
    ).toBeVisible();
    await expect(
      trendingGroup.getByText('search_repositories', { exact: true }),
    ).toBeVisible();
    await expect(
      trendingGroup.getByText(
        'Search public GitHub repositories using standard GitHub query syntax.',
      ),
    ).toBeHidden();
    await trendingGroup
      .getByText('search_repositories', { exact: true })
      .click();
    await expect(
      trendingGroup.getByText(
        'Search public GitHub repositories using standard GitHub query syntax.',
      ),
    ).toBeVisible();
    await expect(
      trendingGroup.getByText('Read-only', { exact: true }).first(),
    ).toHaveClass(/popup-risk-read/);

    const issuesGroup = popup.locator(
      'section[aria-label="Adapter GitHub Issues Helper"]',
    );
    await expect(issuesGroup).toBeVisible();
    await expect(
      issuesGroup.getByText('v1.2.0', { exact: true }),
    ).toBeVisible();
    await expect(
      issuesGroup.getByText('2 declared', { exact: true }),
    ).toBeVisible();
    await expect(
      issuesGroup.getByText('create_issue', { exact: true }),
    ).toBeVisible();
    await expect(
      issuesGroup.getByText(
        'Open a new issue on the current GitHub repository.',
      ),
    ).toBeHidden();
    await issuesGroup.getByText('create_issue', { exact: true }).click();
    await expect(
      issuesGroup.getByText(
        'Open a new issue on the current GitHub repository.',
      ),
    ).toBeVisible();
    await expect(issuesGroup.getByText('Write', { exact: true })).toHaveClass(
      /popup-risk-write/,
    );
    await expect(
      issuesGroup.getByText('close_issue', { exact: true }),
    ).toBeVisible();
    await issuesGroup.getByText('close_issue', { exact: true }).click();
    await expect(
      issuesGroup.getByText(
        'Close an existing GitHub issue and record a closing comment.',
      ),
    ).toBeVisible();
    await expect(
      issuesGroup.getByText('Consequential', { exact: true }),
    ).toHaveClass(/popup-risk-consequential/);

    const noHorizontalOverflow = await popup.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth,
    );
    expect(noHorizontalOverflow).toBe(true);

    await popup.evaluate(
      ({ enabled, disabled }) => {
        Reflect.set(globalThis, '__popupAdapters', [
          enabled,
          { ...disabled, enabled: false },
        ]);
      },
      { enabled: githubAdapter, disabled: githubIssuesAdapter },
    );
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await expect(
      issuesGroup.getByText('Disabled', { exact: true }),
    ).toBeVisible();
    await expect(capabilities.locator('.popup-tab-count')).toHaveText([
      '0',
      '2',
    ]);
    await expect(
      issuesGroup.getByText('create_issue', { exact: true }),
    ).toHaveCount(0);
    await expect(
      trendingGroup.getByText('Installed · waiting for task discovery.'),
    ).toBeVisible();

    // Missing Allow User Scripts surfaces a clear reminder on a single adapter preview.
    await popup.evaluate(
      ({ snapshot, adapter }) => {
        Reflect.set(globalThis, '__popupSnapshot', snapshot);
        Reflect.set(globalThis, '__popupAdapters', [adapter]);
      },
      {
        snapshot: { ...noTask, userScriptsAvailable: false },
        adapter: githubAdapter,
      },
    );
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await expect(
      popup.getByText('Enable Allow User Scripts to use this adapter.'),
    ).toBeVisible();

    // Disabled matching adapter reports a dedicated state instead of claiming none exist.
    await popup.evaluate(
      ({ adapter }) => {
        Reflect.set(globalThis, '__popupAdapters', [
          { ...adapter, enabled: false },
        ]);
      },
      { adapter: githubAdapter },
    );
    await popup.getByRole('button', { name: 'Refresh tools' }).click();
    await expect(
      popup.getByText('Enable this adapter to use it in a task.', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(overview).not.toContainText('Check adapter settings below');
    const options = context.waitForEvent('page');
    await popup
      .getByRole('button', { name: 'Manage adapter', exact: true })
      .click();
    await expect(await options).toHaveURL(/options[.]html#section-adapters$/);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

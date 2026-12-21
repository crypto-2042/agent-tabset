import { execFile } from 'node:child_process';
import { createServer as httpServer } from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { chromium, expect, test } from '@playwright/test';
import {
  PAIRING_DISCOVERY_PORT,
  BridgeSettingsSchema,
  TaskResultSchema,
  parse,
} from '../../packages/protocol/src/index.js';
import {
  DEFAULT_EXTENSION_ID,
  DEV_MARKET_EXTENSION_ID,
} from '../../apps/extension/platform/manifest-key.js';
import { startPairingResponder } from '../../apps/gateway/src/transport/pairing-responder.js';
import type { PairingResponder } from '../../apps/gateway/src/transport/pairing-responder.js';
import { hubDescriptorPath } from '../../apps/gateway/src/transport/hub.js';
import {
  DEV_MARKET_TEST_EXTENSION,
  MARKETPLACE_LOOPBACK_ORIGIN,
  marketplaceBuildDirectory,
} from './marketplace-build.js';
import { TestMcpClient } from './mcp-client.js';
import { closeSettings, openSettings, pairByFile } from './panel-helpers.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';

const execFileAsync = promisify(execFile);

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolvePort, rejectPort) => {
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => resolvePort());
  });
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  await new Promise<void>((resolveClose, rejectClose) =>
    probe.close((error) => (error ? rejectClose(error) : resolveClose())),
  );
  return address.port;
}

// The discovery endpoint uses a fixed port, so it must be free before the test and
// released after it or the next run cannot bind.
async function discoveryPortFree(): Promise<boolean> {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.once('error', () => resolvePort(false));
    probe.listen(PAIRING_DISCOVERY_PORT, '127.0.0.1', () => {
      probe.close(() => resolvePort(true));
    });
  });
}

test('pairs a Gateway by discovery and refuses a foreign offer', async () => {
  test.setTimeout(90_000);
  test.skip(
    !(await discoveryPortFree()),
    `Port ${PAIRING_DISCOVERY_PORT} is already in use.`,
  );
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-discovery-'));
  const profile = join(directory, 'profile');
  const configPath = join(directory, 'gateway.json');
  const extensionPath = resolve(DEV_MARKET_TEST_EXTENSION);
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: testBrowserExecutable(),
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  let responder: PairingResponder | undefined;
  try {
    verifyTestBrowser(context);
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    const extensionId = new URL(worker.url()).hostname;

    // The Gateway starts configured for a DIFFERENT extension, so the handoff must be
    // refused rather than silently re-pointing it.
    responder = await startPairingResponder(
      configPath,
      parse(BridgeSettingsSchema, {
        extensionId: 'b'.repeat(32),
        port: 17891,
        secret: 'a'.repeat(64),
      }),
    );
    // Seed the loopback host grant through Chrome's settings API; the production
    // button still requests it from the user's click gesture.
    const manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
    );
    await manager.close();
    let panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    let settings = await openSettings(panel);
    // Clicking a section jump link adds `#section-*` to options.html; sender checks
    // must keep accepting same-document anchors rather than failing with INTERNAL_ERROR.
    await settings.getByRole('link', { name: 'Gateway', exact: true }).click();
    await expect.poll(() => settings.url()).toContain('#section-gateway');
    // The worker must be able to reach the rendezvous; a missing loopback host grant
    // would surface here as a generic discovery failure.
    await settings
      .getByRole('button', { name: 'Connect local Gateway', exact: true })
      .click();
    await expect(settings.getByRole('alert').first()).toContainText(
      'The assistant is paired with another extension.',
    );
    await expect(settings.getByLabel('Pairing offer')).toHaveCount(0);
    // Verify Site access works after jumping to `#section-site-access`, defaults to
    // HTTPS checkbox, toggles to HTTP when unchecked, and completes site.grant_verify.
    await settings
      .getByRole('link', { name: 'Site access', exact: true })
      .click();
    await expect.poll(() => settings.url()).toContain('#section-site-access');
    const siteSection = settings.getByLabel('Site access grants');
    await siteSection
      .getByText('Grant access to a site', { exact: true })
      .click();
    const useHttps = siteSection.getByLabel('Use HTTPS (uncheck for HTTP)');
    await expect(useHttps).toBeChecked();
    await siteSection.getByLabel('Host').fill('127.0.0.1');
    await expect(siteSection).toContainText('https://127.0.0.1/*');
    await useHttps.uncheck();
    await expect(
      siteSection.getByLabel('Include subdomains'),
    ).not.toBeChecked();
    await expect(siteSection).toContainText('http://127.0.0.1/*');
    // Settings never exposes local file imports for Gateway or Adapters.
    await expect(
      settings.getByText('Pair by importing a configuration file'),
    ).toHaveCount(0);
    await expect(settings.getByText('Import local adapter')).toHaveCount(0);
    const verify: unknown = await settings.evaluate(
      `chrome.runtime.sendMessage(${JSON.stringify({
        method: 'site.grant_verify',
        grant: { protocol: 'http:', hostname: '127.0.0.1', subdomains: false },
      })})`,
    );
    expect(verify).toMatchObject({ ok: true });
    await closeSettings(panel);
    await responder.close();

    // Now an unconfigured Gateway: it learns this extension's ID during pairing.
    responder = await startPairingResponder(
      configPath,
      parse(BridgeSettingsSchema, { port: 17891, secret: 'a'.repeat(64) }),
    );
    panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    settings = await openSettings(panel);
    const offer = settings.getByLabel('Pairing offer');
    await expect(offer).toBeVisible();
    // The fingerprint is the value the user compares against the Gateway terminal.
    const shown = await offer.locator('strong').innerText();
    expect(shown).toMatch(/^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
    // The offer must not reveal the secret to the page, only to trusted storage.
    expect(await offer.innerText()).not.toContain('a'.repeat(64));
    // Initial pairing is one click; the fingerprint above stays an optional check.
    await offer
      .getByRole('button', { name: 'Connect local Gateway', exact: true })
      .click();
    await expect(settings.getByLabel('Pairing offer')).toHaveCount(0);
    await expect(settings.getByLabel('Gateway 17891')).toContainText(
      'WebSocket',
    );
    await expect(settings.locator('.gateway-facts')).toBeVisible();
    await expect(
      settings.getByText('Connection details', { exact: true }),
    ).toHaveCount(0);
    await expect(settings.getByText('Try your first task')).toHaveCount(0);
    await expect(
      settings.getByRole('button', { name: 'Switch Gateway', exact: true }),
    ).toBeVisible();
    // The Gateway persisted the identity it learned.
    expect(responder.settings().extensionId).toBe(extensionId);
  } finally {
    await responder?.close();
    await context.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('pins distinct deterministic IDs for the legacy fixture and dev-market, shares one Hub across concurrent AI agents, and unbinds live via CLI rebind', async () => {
  test.setTimeout(120_000);
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-hub-e2e-'));
  const fixture = httpServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<h1>Hub E2E</h1>');
  });
  await new Promise<void>((resolveListen) =>
    fixture.listen(0, '127.0.0.1', resolveListen),
  );
  const fixtureAddress = fixture.address();
  if (!fixtureAddress || typeof fixtureAddress === 'string')
    throw new Error('No fixture address');
  const fixtureOrigin = `http://127.0.0.1:${fixtureAddress.port}`;

  // Copy the legacy identity fixture into a brand-new folder to prove `manifest.key` pins the
  // extension ID independently of the unpacked path, and load it alongside `dev-market`
  // in the same Chrome profile.
  const movedDefault = join(directory, 'unpacked-v0.8.0');
  await cp(marketplaceBuildDirectory(), movedDefault, {
    recursive: true,
  });
  const devMarketDir = resolve(
    marketplaceBuildDirectory(MARKETPLACE_LOOPBACK_ORIGIN),
  );
  const profile = join(directory, 'profile');
  const configPath = join(directory, 'gateway.json');
  const wsPort = await freePort();
  const originalSecret = 'c'.repeat(64);
  await writeFile(
    configPath,
    JSON.stringify({
      extensionId: DEFAULT_EXTENSION_ID,
      port: wsPort,
      secret: originalSecret,
    }),
    { mode: 0o600 },
  );

  const context = await chromium.launchPersistentContext(profile, {
    executablePath: testBrowserExecutable(),
    headless: true,
    args: [
      `--disable-extensions-except=${movedDefault},${devMarketDir}`,
      `--load-extension=${movedDefault},${devMarketDir}`,
    ],
  });
  let claude: TestMcpClient | undefined;
  let codex: TestMcpClient | undefined;
  try {
    verifyTestBrowser(context);
    await expect
      .poll(
        () =>
          new Set(
            context
              .serviceWorkers()
              .map((worker) => new URL(worker.url()).hostname),
          ),
        { timeout: 30_000 },
      )
      .toEqual(new Set([DEFAULT_EXTENSION_ID, DEV_MARKET_EXTENSION_ID]));

    // Start two concurrent AI agent MCP clients pointing at the EXACT SAME gateway.json.
    // Both connect through the shared local Hub without EADDRINUSE conflicts.
    claude = new TestMcpClient(configPath);
    codex = new TestMcpClient(configPath);
    await claude.initialize('claude-code');
    await codex.initialize('codex');

    const defaultPanel = await context.newPage();
    await defaultPanel.goto(
      `chrome-extension://${DEFAULT_EXTENSION_ID}/sidepanel.html`,
    );
    await pairByFile(defaultPanel, configPath);

    // Claude creates a RUNNING task on the default extension.
    await expect
      .poll(
        async () => JSON.stringify(await claude?.call('browser_task_list', {})),
        { timeout: 15_000 },
      )
      .toBe('{"tasks":[]}');
    const createdA = parse(
      TaskResultSchema,
      await claude.call('browser_task_create', { title: 'Claude workspace' }),
    ).task;
    await claude.call('browser_tab_open', {
      taskId: createdA.id,
      url: `${fixtureOrigin}/claude`,
      discover: false,
    });
    const cardA = defaultPanel.locator(`#task-${createdA.id}`);
    await expect(cardA).toContainText('Claude workspace');

    // Both owners stay authenticated. Codex cannot read or pause Claude's task.
    const createdB = parse(
      TaskResultSchema,
      await codex.call('browser_task_create', { title: 'Codex workspace' }),
    ).task;
    expect(createdB.owner.connectionId).not.toBe(createdA.owner.connectionId);
    expect(
      await codex.call('browser_task_get', { taskId: createdA.id }),
    ).toMatchObject({ code: 'TASK_NOT_OWNED' });
    expect(
      await codex.call('browser_task_pause', { taskId: createdA.id }),
    ).toMatchObject({ code: 'TASK_NOT_OWNED' });
    expect(
      await claude.call('browser_task_get', { taskId: createdA.id }),
    ).toMatchObject({ task: { state: { status: 'RUNNING' } } });
    await expect(cardA).not.toContainText('Paused');

    await expect
      .poll(
        async () => JSON.stringify(await claude?.call('browser_task_list', {})),
        { timeout: 15_000 },
      )
      .toContain(createdA.id);

    // Run explicit CLI `rebind` while BOTH MCP clients stay running (zero restart!).
    const rebindRun = await execFileAsync(
      process.execPath,
      [resolve('apps/gateway/dist/cli.js'), 'rebind'],
      {
        env: { ...process.env, AGENT_TABSET_CONFIG: configPath },
      },
    );
    expect(rebindRun.stdout).toBe('');
    expect(rebindRun.stderr).toContain('no MCP client restart needed');

    expect(await claude.call('browser_task_list', {})).toMatchObject({
      code: 'GATEWAY_REVIEW_REQUIRED',
    });
    const afterRebind = JSON.parse(await readFile(configPath, 'utf8')) as {
      extensionId?: string;
      port: number;
      secret: string;
    };
    expect(afterRebind.extensionId).toBeUndefined();
    expect(afterRebind.port).toBe(wsPort);
    expect(afterRebind.secret).not.toBe(originalSecret);

    // Closing Claude leaves the shared Hub alive for Codex, and closing Codex cleans up.
    await claude.close();
    claude = undefined;
    expect(await codex.call('browser_task_list', {})).toMatchObject({
      code: 'GATEWAY_REVIEW_REQUIRED',
    });
    await codex.close();
    codex = undefined;
    await expect(
      readFile(hubDescriptorPath(configPath), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await claude?.close();
    await codex?.close();
    await context.close();
    await new Promise<void>((resolveClose, rejectClose) =>
      fixture.close((error) => (error ? rejectClose(error) : resolveClose())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test('rebinds a live discovery-paired Hub from the legacy fixture to dev-market via CLI without restarting MCP clients', async () => {
  test.setTimeout(120_000);
  test.skip(
    !(await discoveryPortFree()),
    `Port ${PAIRING_DISCOVERY_PORT} is already in use.`,
  );
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-rebind-e2e-'));
  const defaultDir = resolve(marketplaceBuildDirectory());
  const devMarketDir = resolve(
    marketplaceBuildDirectory(MARKETPLACE_LOOPBACK_ORIGIN),
  );
  const profile = join(directory, 'profile');
  const configPath = join(directory, 'gateway.json');
  const wsPort = await freePort();
  await writeFile(
    configPath,
    JSON.stringify({ port: wsPort, secret: 'd'.repeat(64) }),
    { mode: 0o600 },
  );

  const context = await chromium.launchPersistentContext(profile, {
    executablePath: testBrowserExecutable(),
    headless: true,
    args: [
      `--disable-extensions-except=${defaultDir},${devMarketDir}`,
      `--load-extension=${defaultDir},${devMarketDir}`,
    ],
  });
  let claude: TestMcpClient | undefined;
  let codex: TestMcpClient | undefined;
  try {
    verifyTestBrowser(context);
    await expect
      .poll(
        () =>
          new Set(
            context
              .serviceWorkers()
              .map((worker) => new URL(worker.url()).hostname),
          ),
        { timeout: 30_000 },
      )
      .toEqual(new Set([DEFAULT_EXTENSION_ID, DEV_MARKET_EXTENSION_ID]));

    const manager = await context.newPage();
    for (const id of [DEFAULT_EXTENSION_ID, DEV_MARKET_EXTENSION_ID]) {
      await manager.goto(`chrome://extensions/?id=${id}`);
      await manager.locator('extensions-manager').waitFor();
      await manager.evaluate(
        `chrome.developerPrivate.addHostPermission(${JSON.stringify(id)}, 'http://127.0.0.1/*')`,
      );
    }
    await manager.close();

    claude = new TestMcpClient(configPath);
    codex = new TestMcpClient(configPath);
    await claude.initialize('claude-code');
    await codex.initialize('codex');

    const defaultPanel = await context.newPage();
    await defaultPanel.goto(
      `chrome-extension://${DEFAULT_EXTENSION_ID}/sidepanel.html`,
    );
    // Chrome pre-approves the optional host in the manager, but the extension
    // must still activate it. Exercise the real Settings gesture before testing
    // automatic discovery on the next open.
    const setup = await openSettings(defaultPanel);
    await setup.getByRole('link', { name: 'Site access', exact: true }).click();
    const grants = setup.getByLabel('Site access grants');
    await grants.getByText('Grant access to a site', { exact: true }).click();
    await grants.getByLabel('Host').fill('127.0.0.1');
    await grants.getByLabel('Use HTTPS (uncheck for HTTP)').uncheck();
    await grants.getByRole('button', { name: 'Grant site access' }).click();
    await expect(grants).toContainText('Individual sites (1)');
    await closeSettings(defaultPanel);
    const defaultSettings = await openSettings(defaultPanel);
    expect(new URL(defaultSettings.url()).hostname).toBe(DEFAULT_EXTENSION_ID);
    expect(await discoveryPortFree()).toBe(false);
    expect(
      await defaultSettings.evaluate(
        "chrome.permissions.contains({origins:['http://127.0.0.1/*']})",
      ),
    ).toBe(true);
    const defaultOffer = defaultSettings.getByLabel('Pairing offer');
    await expect(defaultOffer).toBeVisible({ timeout: 15_000 });
    await defaultOffer
      .getByRole('button', { name: 'Connect local Gateway', exact: true })
      .click();
    await expect(
      defaultSettings.getByLabel(`Gateway ${wsPort}`, { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await closeSettings(defaultPanel);

    await expect
      .poll(
        async () => JSON.stringify(await claude?.call('browser_task_list', {})),
        { timeout: 15_000 },
      )
      .toBe('{"tasks":[]}');

    // Before CLI rebind, the dev-market extension (different ID) must be refused.
    const devPanel = await context.newPage();
    await devPanel.goto(
      `chrome-extension://${DEV_MARKET_EXTENSION_ID}/sidepanel.html`,
    );
    const devSettings = await openSettings(devPanel);
    await devSettings
      .getByRole('button', { name: 'Connect local Gateway', exact: true })
      .click();
    await expect(devSettings.getByRole('alert').first()).toContainText(
      'The assistant is paired with another extension.',
    );
    await expect(devSettings.getByRole('alert').first()).toContainText(
      'agent-tabset rebind',
    );

    // Run explicit CLI `rebind` while BOTH MCP clients stay running.
    const rebindRun = await execFileAsync(
      process.execPath,
      [resolve('apps/gateway/dist/cli.js'), 'rebind'],
      {
        env: { ...process.env, AGENT_TABSET_CONFIG: configPath },
      },
    );
    expect(rebindRun.stdout).toBe('');
    expect(rebindRun.stderr).toContain('no MCP client restart needed');

    // Pair the dev-market extension live, then call from the SAME un-restarted clients.
    await devSettings
      .getByRole('button', { name: 'Connect local Gateway', exact: true })
      .click();
    await expect(
      devSettings.getByLabel(`Gateway ${wsPort}`, { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await closeSettings(devPanel);

    await expect
      .poll(
        async () => JSON.stringify(await claude?.call('browser_task_list', {})),
        { timeout: 15_000 },
      )
      .toBe('{"tasks":[]}');
    const afterRebind = parse(
      TaskResultSchema,
      await claude.call('browser_task_create', { title: 'After CLI rebind' }),
    ).task;
    await expect(devPanel.locator(`#task-${afterRebind.id}`)).toContainText(
      'After CLI rebind',
    );

    // Codex seamlessly takes over on the newly bound extension after Claude closes.
    await claude.close();
    claude = undefined;
    await expect
      .poll(
        async () => JSON.stringify(await codex?.call('browser_task_list', {})),
        { timeout: 15_000 },
      )
      .toBe('{"tasks":[]}');
    await codex.close();
    codex = undefined;
    expect(await discoveryPortFree()).toBe(true);
  } finally {
    await claude?.close();
    await codex?.close();
    await context.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Gateway Playground keeps prompts and navigation on the local demo routes', async () => {
  const port = await freePort();
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-demo-'));
  const responder = await startPairingResponder(
    join(directory, 'gateway.json'),
    parse(BridgeSettingsSchema, { port: 17891, secret: 'a'.repeat(64) }),
    port,
  );
  try {
    const context = await chromium.launchPersistentContext(directory, {
      executablePath: testBrowserExecutable(),
      headless: true,
      locale: 'en-US',
      args: ['--enable-features=WebMCPTesting'],
    });
    try {
      verifyTestBrowser(context);
      const page = await context.newPage();
      const base = `http://127.0.0.1:${port}/playground/`;
      await page.goto(base);
      await expect(page).toHaveTitle('AgentTabset · WebMCP Playground');
      if (test.info().project.name.startsWith('native-')) {
        await expect(page.locator('#status')).toContainText(
          'Native tools registered',
        );
      } else {
        await expect(page.locator('#status')).toContainText(
          'Native WebMCP unavailable',
        );
      }
      await expect(page.locator('#single')).toContainText(base);
      await expect(page.locator('#multi')).toContainText(base + 'b');
      await expect(page.locator('#search-guide')).toContainText(
        base + '?products',
      );
      await page.getByLabel('Language').selectOption('zh');
      await expect(page.locator('#single')).toContainText('读取数值');
      await page.locator('nav a[href="a"]').click();
      await expect(page).toHaveURL(base + 'a');
      await expect(page.locator('#source')).toBeVisible();
      await page.locator('nav a[href="b"]').click();
      await expect(page.locator('#target')).toBeVisible();
    } finally {
      await context.close();
    }
  } finally {
    await responder.close();
    await rm(directory, { recursive: true, force: true });
  }
});

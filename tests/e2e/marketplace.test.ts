import {
  closeSettings,
  openSettings,
  pairByFile,
  readyWorker,
  setDebugMode,
} from './panel-helpers.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import {
  startLoopbackMarketplace,
  startMarketplace,
  marketplaceAdapter,
} from './marketplace-fixture.js';
import { spkiArgument } from './marketplace-tls.js';
import {
  MARKETPLACE_LOOPBACK_ORIGIN,
  MARKETPLACE_LOOPBACK_PORT,
  DEV_MARKET_WITH_POPUP_PERMISSION,
  marketplaceBuildDirectory,
} from './marketplace-build.js';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer as createPortServer } from 'node:net';
import { mkdtemp, readFile, rm, writeFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  ADAPTER_OFFER_PAGE_TIMEOUT_MS,
  AdapterOfferFailureCodeSchema,
  AdapterPackageSchema,
  AdapterStoreSchema,
  MARKETPLACE_BRIDGE_CHANNEL,
  PanelResponseSchema,
  JsonObjectSchema,
  adapterPackagePath,
  adapterSigningPayload,
  parse,
  safeParse,
} from '../../packages/protocol/src/index.js';
import { TestMcpClient } from './mcp-client.js';

async function reviewFrame(market: Page) {
  const find = () =>
    market
      .frames()
      .find(
        (frame) =>
          frame.url().startsWith('chrome-extension://') &&
          new URL(frame.url()).pathname === '/market-review.html',
      );
  await expect.poll(() => Boolean(find())).toBe(true);
  const frame = find();
  if (!frame) throw new Error('Missing review frame');
  await market.bringToFront();
  return frame;
}

// Drives the open, extensionId-free `window.postMessage` bridge directly from the
// marketplace web page — never supplying any Chrome extensionId.
async function sendMarketplaceBridge(
  page: Page,
  payload: unknown,
  options?: { providerId?: string; timeoutMs?: number },
): Promise<unknown> {
  return page.evaluate(
    (input) =>
      new Promise((resolve) => {
        const requestId = input.requestId;
        const timer = setTimeout(() => {
          window.removeEventListener('message', onMessage);
          resolve({ channel: 'timeout' });
        }, input.timeoutMs);
        function onMessage(event: MessageEvent) {
          if (
            event.source !== window ||
            event.origin !== window.location.origin
          )
            return;
          const raw: unknown = event.data;
          if (typeof raw !== 'object' || raw === null) return;
          if (
            Reflect.get(raw, 'channel') !== input.channel ||
            Reflect.get(raw, 'direction') !== 'extension-to-page' ||
            Reflect.get(raw, 'requestId') !== requestId
          )
            return;
          clearTimeout(timer);
          window.removeEventListener('message', onMessage);
          resolve(raw);
        }
        window.addEventListener('message', onMessage);
        window.postMessage(
          {
            channel: input.channel,
            direction: 'page-to-extension',
            requestId,
            ...(input.providerId ? { providerId: input.providerId } : {}),
            payload: input.payload,
          },
          window.location.origin,
        );
      }),
    {
      channel: MARKETPLACE_BRIDGE_CHANNEL,
      requestId: randomUUID(),
      payload,
      providerId: options?.providerId,
      timeoutMs: options?.timeoutMs ?? 5000,
    },
  );
}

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

// Copy an isolated marketplace fixture so each profile loads its own directory.
async function stagedExtension(
  directory: string,
  origin: string | undefined,
): Promise<string> {
  const source = marketplaceBuildDirectory(origin);
  const extensionPath = join(directory, 'extension');
  await cp(source, extensionPath, { recursive: true });
  return extensionPath;
}

test('Marketplace HTTPS handoff → staged review → installed provenance', async () => {
  test.setTimeout(180000);
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-market-'));
  const marketplace = await startMarketplace(directory, [
    await marketplaceAdapter('Fixture Adapter'),
  ]);
  const release = [...marketplace.releases.values()][0];
  if (!release) throw new Error('Missing release');
  // The marketplace origin must be a canonical HTTPS origin on the default port, which
  // is what the build configuration and the worker both require. Without the ability to
  // bind 443 the scenario is reported as blocked: a different port, an HTTP origin, a
  // mock fetch or a disabled certificate check would all be weaker evidence.
  test.skip(
    !marketplace.available,
    'Port 443 is unavailable, so the canonical marketplace origin cannot be served.',
  );
  // The marketplace origin is a build-time value. This build designates the fixture
  // origin, so the manifest match, the CSP entry and the worker's accepted set agree.
  const extensionPath = await stagedExtension(directory, marketplace.origin);
  const spki = await spkiArgument(directory);
  const launch = () =>
    chromium.launchPersistentContext(join(directory, 'profile'), {
      executablePath: testBrowserExecutable(),
      headless: true,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        spki,
        // The marketplace host resolves to the loopback fixture without touching the
        // machine's DNS or hosts file, and without relaxing origin validation.
        '--host-resolver-rules=MAP marketplace.test 127.0.0.1',
      ],
    });
  const context = await launch();
  let client: TestMcpClient | undefined;
  try {
    verifyTestBrowser(context);
    const worker = await readyWorker(context);
    const extensionId = new URL(worker.url()).hostname;
    // The marketplace build must actually contain the derived content script and CSP,
    // without requiring externally_connectable or hardcoded extension IDs.
    const manifest: unknown = await worker.evaluate(
      'chrome.runtime.getManifest()',
    );
    const parsedManifest = parse(JsonObjectSchema, manifest);
    expect(parsedManifest['externally_connectable']).toBeUndefined();
    expect(parsedManifest['content_scripts']).toEqual([
      expect.objectContaining({
        matches: [`${marketplace.origin}/adapters/*`],
        run_at: 'document_start',
      }),
    ]);
    const cspValue: unknown = parse(
      JsonObjectSchema,
      parsedManifest['content_security_policy'],
    )['extension_pages'];
    const csp = typeof cspValue === 'string' ? cspValue : '';
    expect(csp).toContain(
      `connect-src ws://127.0.0.1:* http://127.0.0.1:* ${marketplace.origin}`,
    );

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
    await mcp.initialize();
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await pairByFile(panel, config);
    await closeSettings(panel);
    await setDebugMode(panel);

    // The marketplace page speaks the open window.postMessage bridge without knowing extensionId.
    const market = await context.newPage();
    await market.goto(`${marketplace.origin}/`);
    const sendExternal = async (message: unknown, timeoutMs?: number) => {
      const reply = await sendMarketplaceBridge(
        market,
        message,
        timeoutMs === undefined ? undefined : { timeoutMs },
      );
      return typeof reply === 'object' && reply !== null && 'payload' in reply
        ? Reflect.get(reply, 'payload')
        : reply;
    };
    const send = (url: string) =>
      sendExternal({ type: 'adapter.offer', url, name: 'Fixture Adapter' });

    // H14: homepage does not even receive the bridge content script.
    expect(
      await sendExternal(
        { type: 'adapter.status', adapterId: 'fixture-adapter' },
        400,
      ),
    ).toEqual({ channel: 'timeout' });
    // H13: navigating to the adapter detail page allows querying ONLY that adapterId.
    await market.goto(`${marketplace.origin}/adapters/fixture-adapter/`);
    expect(
      await sendExternal({
        type: 'adapter.status',
        adapterId: 'other-adapter',
      }),
    ).toEqual({ ok: false, code: 'ADAPTER_OFFER_REJECTED' });
    expect(
      await sendExternal({
        type: 'adapter.status',
        adapterId: 'fixture-adapter',
      }),
    ).toMatchObject({
      ok: true,
      downloadPermission: false,
      installed: null,
    });

    // H03: without the download grant the offer cannot even be fetched.
    expect(await send(`${marketplace.origin}${release.packagePath}`)).toEqual({
      ok: false,
      code: 'HOST_PERMISSION_REQUIRED',
    });
    expect(marketplace.requests).toHaveLength(0);

    // Granting the download permission from Settings enables downloads.
    const settings = await openSettings(panel);
    await settings.getByRole('link', { name: 'Advanced', exact: true }).click();
    const download = settings.getByRole('region', {
      name: 'Marketplace download',
      exact: true,
    });
    await expect(download).toContainText(marketplace.origin);
    await download
      .getByRole('button', {
        name: 'Allow downloads',
        exact: true,
      })
      .click();
    await expect(
      download.getByRole('button', { name: 'Check for updates' }),
    ).toBeVisible();
    await closeSettings(panel);

    // H04: a path whose digest does not match the served bytes is refused, and the page
    // is told nothing beyond the fixed code.
    const mismatched =
      marketplace.origin +
      adapterPackagePath({
        adapterId: 'fixture-adapter',
        version: '0.2.0',
        packageDigest: 'f'.repeat(64),
      });
    expect(await send(mismatched)).toEqual({
      ok: false,
      code: 'ADAPTER_INTEGRITY_FAILED',
    });
    // H02: a page without extension messaging gets no channel at all, which the site
    // treats as an unconfirmed handoff rather than an installed state.
    const other = await context.newPage();
    await other.goto('http://127.0.0.1:9/');
    expect(
      await other.evaluate(
        'typeof (globalThis as unknown as { chrome?: unknown }).chrome',
      ),
    ).toBe('undefined');

    // H01: the legitimate handoff stages the package without installing it.
    expect(await send(`${marketplace.origin}${release.packagePath}`)).toEqual({
      ok: true,
      name: 'Fixture Adapter',
    });
    expect(
      await worker.evaluate(
        "chrome.storage.local.get('adapters').then(value => value.adapters)",
      ),
    ).toBeUndefined();
    expect(await worker.evaluate('chrome.userScripts.getScripts()')).toEqual(
      [],
    );

    // H06: while an offer is staged, a second one is refused rather than overwriting it.
    expect(await send(`${marketplace.origin}${release.packagePath}`)).toEqual({
      ok: false,
      code: 'ADAPTER_OFFER_BUSY',
    });

    await closeSettings(panel);
    const reviewSettings = await reviewFrame(market);
    const review = reviewSettings.getByLabel('Marketplace adapter review', {
      exact: true,
    });
    await expect(review).toBeVisible({ timeout: 10000 });
    await expect(review).toContainText(release.sourceDigest);
    await expect(review).toContainText(release.packageDigest);
    await expect(review).toContainText('New installation');
    await expect(review).toContainText(
      `Downloaded from ${marketplace.origin}${release.packagePath}`,
    );
    await expect(review).toContainText('declared in the package');

    // H03: refusing the target-site grant must not submit the installation.
    await reviewSettings.evaluate(
      'globalThis.marketPermissionRequest = chrome.permissions.request; chrome.permissions.request = () => Promise.resolve(false)',
    );
    await review
      .getByRole('button', { name: 'Install reviewed adapter', exact: true })
      .click();
    await expect(
      reviewSettings.getByText(
        'Site access was not granted. No installation or update was requested.',
        { exact: true },
      ),
    ).toBeVisible();
    expect(
      await worker.evaluate(
        "chrome.storage.local.get('adapters').then(value => value.adapters)",
      ),
    ).toBeUndefined();
    await reviewSettings.evaluate(
      'chrome.permissions.request = globalThis.marketPermissionRequest',
    );

    // H01 end: with the user's target-site grant the commit lands with marketplace
    // provenance, and the source is still not executed.
    const manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
    );
    await review
      .getByRole('button', { name: 'Install reviewed adapter', exact: true })
      .click();
    await expect(reviewSettings.getByRole('status')).toContainText(
      'Adapter installed',
    );
    await expect(reviewSettings.getByRole('status')).toContainText(
      'Fixture Adapter',
    );
    await expect(
      reviewSettings.getByRole('button', { name: 'Done' }),
    ).toHaveCount(0);
    await expect(review).toHaveCount(0);
    await expect
      .poll(() => reviewSettings.isDetached(), { timeout: 5000 })
      .toBe(true);
    const management = await openSettings(panel);
    await management
      .getByRole('link', { name: 'Adapters', exact: true })
      .click();
    const installed = management.getByLabel('Installed fixture-adapter', {
      exact: true,
    });
    await installed.getByRole('button', { name: /^Details/ }).click();
    await expect(installed).toContainText('Integrity: verified');
    await expect(installed).toContainText('Downloaded from:');
    await expect(installed).toContainText(marketplace.origin);
    await expect(installed).toContainText(release.packagePath);
    await installed.getByRole('button', { name: 'Close', exact: true }).click();
    await closeSettings(panel);
    expect(await worker.evaluate('chrome.userScripts.getScripts()')).toEqual(
      [],
    );
    const stored = parse(
      AdapterStoreSchema,
      await worker.evaluate(
        "chrome.storage.local.get('adapters').then(value => value.adapters)",
      ),
    );
    expect(stored.version).toBe(2);
    expect(stored.adapters[0]?.provenance).toEqual({
      kind: 'marketplace',
      origin: marketplace.origin,
      packagePath: release.packagePath,
    });
    // H13 continued: after installation, the detail page observes installed version/digest.
    expect(
      await sendExternal({
        type: 'adapter.status',
        adapterId: 'fixture-adapter',
      }),
    ).toMatchObject({
      ok: true,
      downloadPermission: true,
      installed: {
        version: release.pack.manifest.version,
        packageDigest: release.packageDigest,
        enabled: true,
      },
    });
    // The staged offer is consumed; a repeat of the same message is rate limited.
    expect(await send(`${marketplace.origin}${release.packagePath}`)).toEqual({
      ok: false,
      code: 'ADAPTER_OFFER_RATE_LIMITED',
    });

    // H05: slow, truncated and BOM-prefixed bodies end in fixed codes and free the slot.
    marketplace.setMode('redirect');
    await expect
      .poll(async () => JSON.stringify(await send(mismatched)), {
        timeout: 15000,
      })
      .toBe(JSON.stringify({ ok: false, code: 'ADAPTER_OFFER_REJECTED' }));
    marketplace.setMode('truncate');
    await expect
      .poll(async () => JSON.stringify(await send(mismatched)), {
        timeout: 15000,
      })
      .toBe(JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT' }));
    marketplace.setMode('bom');
    await expect
      .poll(async () => JSON.stringify(await send(mismatched)), {
        timeout: 15000,
      })
      .toBe(JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT' }));
    marketplace.setMode('slow');
    await expect
      .poll(async () => JSON.stringify(await send(mismatched)), {
        timeout: 25000,
      })
      .toBe(JSON.stringify({ ok: false, code: 'REQUEST_TIMEOUT' }));
    marketplace.setMode('serve');
    // A refused download never becomes a pending review.
    const refusedCheckSettings = await openSettings(panel);
    await refusedCheckSettings.getByRole('link', { name: 'Adapters' }).click();
    await expect(
      refusedCheckSettings.getByText('Review pending adapter'),
    ).toHaveCount(0);
    await expect(
      refusedCheckSettings.getByLabel('Offered adapter', { exact: true }),
    ).toHaveCount(0);
    await closeSettings(panel);

    // H12: revoking the market grant stops new downloads and blocks a new commit.
    await panel.evaluate(
      `chrome.permissions.remove({ origins: [${JSON.stringify(`${marketplace.origin}/*`)}] })`,
    );
    await expect
      .poll(
        async () =>
          JSON.stringify(
            await send(`${marketplace.origin}${release.packagePath}`),
          ),
        {
          timeout: 15000,
        },
      )
      .toBe(JSON.stringify({ ok: false, code: 'HOST_PERMISSION_REQUIRED' }));
    await manager.close();
  } finally {
    await client?.close();
    await context.close();
    await marketplace.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('fixture without a designated origin has no marketplace capability', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-nomarket-'));
  const extensionPath = await stagedExtension(directory, undefined);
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
  try {
    verifyTestBrowser(context);
    const worker = await readyWorker(context);
    const manifest = parse(
      JsonObjectSchema,
      await worker.evaluate('chrome.runtime.getManifest()'),
    );
    // No externally_connectable, no content_scripts, and loopback-only CSP.
    expect(manifest['externally_connectable']).toBeUndefined();
    expect(manifest['content_scripts']).toBeUndefined();
    expect(
      parse(JsonObjectSchema, manifest['content_security_policy'])[
        'extension_pages'
      ],
    ).toBe(
      "script-src 'self'; object-src 'self'; connect-src ws://127.0.0.1:* http://127.0.0.1:*",
    );
    const panel = await context.newPage();
    await panel.goto(
      `chrome-extension://${new URL(worker.url()).hostname}/sidepanel.html`,
    );
    const settings = await openSettings(panel);
    await expect(
      settings.getByRole('link', { name: 'Marketplace' }),
    ).toHaveCount(0);
    // The marketplace download section does not exist without a designated origin.
    await expect(
      settings.getByRole('region', {
        name: 'Marketplace download',
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      settings.getByRole('heading', { name: 'Settings', exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the failure code set stays closed', () => {
  for (const code of [
    'INVALID_ARGUMENT',
    'ADAPTER_OFFER_REJECTED',
    'HOST_PERMISSION_REQUIRED',
    'ADAPTER_OFFER_BUSY',
    'ADAPTER_OFFER_RATE_LIMITED',
    'REQUEST_TIMEOUT',
    'ADAPTER_INTEGRITY_FAILED',
    'INTERNAL_ERROR',
  ])
    expect(safeParse(AdapterOfferFailureCodeSchema, code).success).toBe(true);
  expect(
    safeParse(AdapterOfferFailureCodeSchema, 'ADAPTER_OFFER_EXPIRED').success,
  ).toBe(false);
});

// Proves the marketplace build's derived origin actually reaches the running worker:
// the manifest carries the match, the CSP carries the connect entry, and the snapshot
// offers the Settings entry point. Chrome cannot be pointed at a `.test` origin here,
// so this asserts the wiring rather than a live handoff.
test('marketplace build wires the designated origin into the worker', async () => {
  test.setTimeout(90000);
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-wire-'));
  const extensionPath = await stagedExtension(
    directory,
    'https://market.example',
  );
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
  try {
    // The first service worker reported can still be starting, where chrome.runtime is
    // not yet bound; readyWorker waits for one that actually answers.
    const worker = await readyWorker(context);
    const manifest = parse(
      JsonObjectSchema,
      await worker.evaluate('chrome.runtime.getManifest()'),
    );
    expect(manifest['externally_connectable']).toBeUndefined();
    expect(manifest['content_scripts']).toEqual([
      expect.objectContaining({
        matches: ['https://market.example/adapters/*'],
        run_at: 'document_start',
      }),
    ]);
    const cspValue: unknown = parse(
      JsonObjectSchema,
      manifest['content_security_policy'],
    )['extension_pages'];
    expect(typeof cspValue === 'string' ? cspValue : '').toContain(
      'http://127.0.0.1:* https://market.example',
    );
    const panel = await context.newPage();
    await panel.goto(
      `chrome-extension://${new URL(worker.url()).hostname}/sidepanel.html`,
    );
    await expect(
      panel.getByRole('heading', { name: 'Tasks', exact: true }),
    ).toBeVisible({ timeout: 30000 });
    // The panel reads the origin from the snapshot, which comes from the same manifest.
    const snapshot: unknown = await panel.evaluate(
      "chrome.runtime.sendMessage({ method: 'panel.snapshot' })",
    );
    const response = parse(PanelResponseSchema, snapshot);
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.snapshot.marketplaces).toEqual([
        {
          origin: 'https://market.example',
          downloadEnabled: false,
        },
      ]);
      expect(response.snapshot.pendingAdapterOffer).toBeUndefined();
    }
    const settings = await openSettings(panel);
    await settings.getByRole('link', { name: 'Adapters', exact: true }).click();
    await expect(
      settings.getByRole('button', {
        name: 'Browse WebMCP Marketplace',
        exact: true,
      }),
    ).toHaveCount(0);
    await settings.getByRole('link', { name: 'Advanced', exact: true }).click();
    const download = settings.getByRole('region', {
      name: 'Marketplace download',
      exact: true,
    });
    await expect(
      download.getByRole('button', {
        name: 'Allow downloads',
        exact: true,
      }),
    ).toBeVisible();
    // Chrome permission changes update the open Settings page.
    const extensionId = new URL(worker.url()).hostname;
    const manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'https://market.example/*')`,
    );
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://second.example/*')`,
    );
    await manager.close();
    await settings.bringToFront();
    await download
      .getByRole('button', {
        name: 'Allow downloads',
        exact: true,
      })
      .click();
    await expect(
      download.getByRole('button', {
        name: 'Check for updates',
        exact: true,
      }),
    ).toBeVisible({ timeout: 10000 });
    const address = download.getByLabel('Market address');
    await address.fill('http://second.example/path');
    await download.getByRole('button', { name: 'Add market' }).click();
    await expect(download.getByRole('alert')).toBeVisible();
    await address.fill('http://second.example:4173');
    await download.getByRole('button', { name: 'Add market' }).click();
    const rows = download.getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(
      rows.getByRole('button', { name: 'Check for updates' }),
    ).toHaveCount(2);
    const second = rows.filter({ hasText: 'http://second.example:4173' });
    await expect(second).toBeVisible();
    const inputBox = await address.boundingBox();
    const addBox = await download
      .getByRole('button', { name: 'Add market' })
      .boundingBox();
    expect(inputBox?.y).toBe(addBox?.y);
    await settings.screenshot({
      path: test.info().outputPath('advanced.png'),
      fullPage: true,
    });
    await settings.setViewportSize({ width: 360, height: 740 });
    await settings.emulateMedia({ colorScheme: 'dark' });
    await expect(settings.locator('html')).toHaveJSProperty('scrollWidth', 360);
    await settings.screenshot({
      path: test.info().outputPath('advanced-narrow.png'),
      fullPage: true,
    });
    await settings.setViewportSize({ width: 1100, height: 880 });
    await expect
      .poll(() =>
        worker.evaluate(
          "chrome.scripting.getRegisteredContentScripts({ids:['selected-market']}).then(list=>list[0]?.matches)",
        ),
      )
      .toEqual(['http://second.example/adapters/*']);
    await expect(
      download.getByText('HTTP downloads can be tampered with in transit.'),
    ).toBeVisible();
    await settings.route(
      'http://second.example:4173/catalog/v1/index.json',
      (route) => route.fulfill({ json: { schemaVersion: 1, entries: [] } }),
    );
    await second.getByRole('button', { name: 'Check for updates' }).click();
    await expect(
      download.getByText('No active adapters in this index'),
    ).toBeVisible();
    await address.fill('https://market.example');
    await download.getByRole('button', { name: 'Add market' }).click();
    await expect(download.getByRole('alert')).toHaveText(
      'This market is already listed.',
    );
    await expect(rows).toHaveCount(2);
    await settings.reload();
    await expect(second).toBeVisible();
    expect(
      await panel.evaluate(
        "chrome.runtime.sendMessage({method:'marketplace.remove',origin:'http://second.example:4173'})",
      ),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    await second.getByRole('button', { name: 'Remove', exact: true }).click();
    await second.getByRole('button', { name: 'Confirm remove' }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('https://market.example');
    expect(
      await worker.evaluate(
        "chrome.scripting.getRegisteredContentScripts({ids:['selected-market']})",
      ),
    ).toEqual([]);
    await expect(
      download.getByRole('button', { name: 'Stop marketplace downloads' }),
    ).toHaveCount(0);
    await settings.evaluate(
      "chrome.permissions.remove({origins:['https://market.example/*']})",
    );
    await expect(
      download.getByRole('button', {
        name: 'Allow downloads',
        exact: true,
      }),
    ).toBeVisible({ timeout: 10000 });
    await closeSettings(panel);
  } finally {
    await context.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const host of ['market.test', '192.168.10.42']) {
  test(`selected HTTP market on ${host} supports reviewed installation`, async () => {
    test.setTimeout(60000);
    const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-http-'));
    const extensionPath = await stagedExtension(
      directory,
      MARKETPLACE_LOOPBACK_ORIGIN,
    );
    // Pre-grant the test market and the fixture adapter target in the isolated copy. Headless Chrome cannot
    // accept the native permission prompt. Settings still selects the exact port.
    const path = join(extensionPath, 'manifest.json');
    const manifest = parse(
      JsonObjectSchema,
      JSON.parse(await readFile(path, 'utf8')),
    );
    await writeFile(
      path,
      JSON.stringify({
        ...manifest,
        host_permissions: [`http://${host}/*`, 'http://127.0.0.1/*'],
      }),
    );
    const market = await startLoopbackMarketplace(
      [await marketplaceAdapter('Fixture Adapter')],
      await freePort(),
    );
    const origin = `http://${host}:${market.port}`;
    const context = await chromium.launchPersistentContext(
      join(directory, 'profile'),
      {
        executablePath: testBrowserExecutable(),
        headless: true,
        args: [
          `--disable-extensions-except=${extensionPath}`,
          `--load-extension=${extensionPath}`,
          `--host-resolver-rules=MAP ${host} 127.0.0.1`,
          '--no-proxy-server',
        ],
      },
    );
    try {
      verifyTestBrowser(context);
      const worker = await readyWorker(context);
      const panel = await context.newPage();
      await panel.goto(
        `chrome-extension://${new URL(worker.url()).hostname}/sidepanel.html`,
      );
      const settings = await openSettings(panel);
      await settings
        .getByRole('link', { name: 'Advanced', exact: true })
        .click();
      const section = settings.getByRole('region', {
        name: 'Marketplace download',
      });
      await section.getByLabel('Market address').fill(origin);
      await section.getByRole('button', { name: 'Add market' }).click();
      await expect(section.getByText(origin, { exact: true })).toBeVisible();
      await section
        .getByLabel('Market address')
        .fill('http://127.0.0.1:' + market.port);
      await section.getByRole('button', { name: 'Add market' }).click();
      await expect(section.getByRole('listitem')).toHaveCount(3);
      const page = await context.newPage();
      // The bridge checks the active market asynchronously before listening.
      await page.addInitScript((channel) => {
        window.addEventListener('message', (event) => {
          const data: unknown = event.data;
          if (
            event.source === window &&
            event.origin === location.origin &&
            typeof data === 'object' &&
            data !== null &&
            Reflect.get(data, 'channel') === channel &&
            Reflect.get(data, 'event') === 'ready'
          )
            performance.mark('marketplace-ready');
        });
      }, MARKETPLACE_BRIDGE_CHANNEL);
      await page.goto(`${origin}/adapters/fixture-adapter/`);
      expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
      await page.waitForFunction(
        () => performance.getEntriesByName('marketplace-ready').length > 0,
      );
      const query = { type: 'adapter.status', adapterId: 'fixture-adapter' };
      const status = parse(
        JsonObjectSchema,
        await sendMarketplaceBridge(page, query),
      );
      expect(status).toMatchObject({
        payload: { ok: true, installed: null, downloadPermission: true },
      });
      const providerId = status['providerId'];
      if (typeof providerId !== 'string')
        throw new Error('Missing provider ID');
      const release = [...market.releases.values()][0];
      if (!release) throw new Error('Missing release');
      const offer = {
        type: 'adapter.offer',
        name: 'Fixture Adapter',
        url: origin + release.packagePath,
      };
      expect(
        await sendMarketplaceBridge(
          page,
          { ...offer, url: `http://${host}:1${release.packagePath}` },
          { providerId },
        ),
      ).toMatchObject({
        payload: { ok: false, code: 'ADAPTER_OFFER_REJECTED' },
      });
      expect(market.requests).toHaveLength(0);
      expect(
        await sendMarketplaceBridge(page, offer, { providerId }),
      ).toMatchObject({ payload: { ok: true }, providerId });
      expect(market.requests).toEqual([
        { path: release.packagePath, method: 'GET' },
      ]);
      const review = await reviewFrame(page);
      await review
        .getByRole('button', { name: 'Install reviewed adapter', exact: true })
        .click();
      await expect(review.getByRole('status')).toContainText(
        'Adapter installed',
      );
      expect(await sendMarketplaceBridge(page, query)).toMatchObject({
        payload: {
          ok: true,
          installed: { packageDigest: release.packageDigest },
        },
      });
      await settings.bringToFront();
      await settings.route('**/catalog/v1/index.json', (route) =>
        route.fulfill({
          json: {
            schemaVersion: 1,
            entries: [
              {
                kind: 'adapter',
                status: 'active',
                domains: ['example.test'],
                title: 'Fixture Adapter',
                detailPath: '/adapters/fixture-adapter/',
                detail: { recommendedVersion: '9.0.0' },
              },
            ],
          },
        }),
      );
      const row = section.getByRole('listitem').filter({ hasText: origin });
      const other = section
        .getByRole('listitem')
        .filter({ hasText: 'http://127.0.0.1:' + market.port });
      await other.getByRole('button', { name: 'Check for updates' }).click();
      await expect(other.getByRole('status')).toHaveText(
        'No adapter updates found.',
      );
      await row.getByRole('button', { name: 'Check for updates' }).click();
      await expect(row.getByRole('status')).toHaveText(
        'Updates available. Review them in Adapters.',
      );
      await settings
        .getByRole('link', { name: 'Adapters', exact: true })
        .click();
      const update = settings.getByRole('button', {
        name: 'Review available update',
      });
      await expect(update).toHaveCount(1);
      await expect(settings.locator('p').filter({ has: update })).toContainText(
        origin,
      );
    } finally {
      await context.close();
      await market.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

// Real browser end-to-end verification using an explicit loopback development build
// configured for the test server. Proves external messaging, detail-page status
// probe (H13/H14), review dialog on missing download permission (H03), real HTTP
// package fetch + SHA-256 verification + auto-expanded review in the market tab, commit with v2
// provenance, disable/enable sync and download grant revocation (H12) in real Chrome.
// Does NOT substitute for port-443 production TLS verification above.
function signedRelease() {
  const input = parse(AdapterPackageSchema, {
    manifest: {
      schemaVersion: 3,
      id: 'fixture-adapter',
      name: 'Fixture Adapter',
      version: '3.0.0',
      origin: MARKETPLACE_LOOPBACK_ORIGIN,
      entry: 'index.js',
      capabilities: {
        domRead: true,
        domWrite: false,
        openTabs: false,
        network: [],
        storage: false,
      },
      tools: [
        {
          name: 'title',
          description: 'Read the page title',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'string' },
          annotations: { readOnlyHint: true },
        },
      ],
    },
    source:
      "toolManager.registerTool({name:'title',execute(){return document.title;}});",
  });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publisher = {
    publicKey: publicKey
      .export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('hex'),
    signature: sign(null, adapterSigningPayload(input), privateKey).toString(
      'hex',
    ),
  };
  return parse(AdapterPackageSchema, {
    manifest: { ...input.manifest, publisher },
    source: input.source,
  });
}
async function loopbackHandoff(schemaVersion: 1 | 2 | 3) {
  test.setTimeout(120000);
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-loopback-'));
  const legacy = await marketplaceAdapter('Fixture Adapter');
  const pack =
    schemaVersion === 3
      ? signedRelease()
      : schemaVersion === 1
        ? legacy
        : parse(AdapterPackageSchema, {
            manifest: {
              schemaVersion: 2,
              id: legacy.manifest.id,
              name: legacy.manifest.name,
              version: '2.0.0',
              origin: MARKETPLACE_LOOPBACK_ORIGIN,
              entry: 'index.js',
              tools: legacy.manifest.tools.map((tool) => ({
                ...tool,
                pathMatches: '^/browse/[^/]+$',
              })),
            },
            source: legacy.source,
          });
  const marketplace = await startLoopbackMarketplace(
    [
      pack,
      parse(AdapterPackageSchema, {
        ...legacy,
        manifest: {
          ...legacy.manifest,
          id: 'other-adapter',
          name: 'Other Adapter',
        },
      }),
    ],
    MARKETPLACE_LOOPBACK_PORT,
  );
  const release = [...marketplace.releases.values()][0];
  if (!release) throw new Error('Missing release');
  const extensionPath =
    schemaVersion === 2
      ? resolve(DEV_MARKET_WITH_POPUP_PERMISSION)
      : await stagedExtension(directory, MARKETPLACE_LOOPBACK_ORIGIN);
  const context = await chromium.launchPersistentContext(
    join(directory, 'profile'),
    {
      executablePath: testBrowserExecutable(),
      headless: true,
      viewport: null,
      ignoreDefaultArgs: ['--disable-popup-blocking'],
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    },
  );
  try {
    verifyTestBrowser(context);
    const worker = await readyWorker(context);
    const manifest = parse(
      JsonObjectSchema,
      await worker.evaluate('chrome.runtime.getManifest()'),
    );
    expect(manifest['externally_connectable']).toBeUndefined();
    expect(manifest['content_scripts']).toEqual([
      expect.objectContaining({
        matches: ['http://127.0.0.1/adapters/*'],
        run_at: 'document_start',
      }),
    ]);

    // The marketplace page never receives or knows any Chrome extensionId.
    const market = await context.newPage();
    await market.goto(`${marketplace.origin}/`);

    // H14: homepage does not inject the bridge content script at all.
    expect(
      await sendMarketplaceBridge(
        market,
        { type: 'adapter.status', adapterId: 'fixture-adapter' },
        { timeoutMs: 400 },
      ),
    ).toEqual({ channel: 'timeout' });

    // H13: adapter detail page discovers the extension without extensionId and queries
    // ONLY its own adapterId.
    await market.goto(`${marketplace.origin}/adapters/fixture-adapter/`);
    expect(
      await sendMarketplaceBridge(market, {
        type: 'adapter.status',
        adapterId: 'other-adapter',
      }),
    ).toMatchObject({
      channel: MARKETPLACE_BRIDGE_CHANNEL,
      direction: 'extension-to-page',
      clientName: 'AgentTabset',
      payload: { ok: false, code: 'ADAPTER_OFFER_REJECTED' },
    });
    const initialStatus = parse(
      JsonObjectSchema,
      await sendMarketplaceBridge(market, {
        type: 'adapter.status',
        adapterId: 'fixture-adapter',
      }),
    );
    expect(initialStatus).toMatchObject({
      channel: MARKETPLACE_BRIDGE_CHANNEL,
      direction: 'extension-to-page',
      clientName: 'AgentTabset',
      payload: {
        ok: true,
        downloadPermission: false,
        installed: null,
      },
    });
    const providerId =
      typeof initialStatus['providerId'] === 'string'
        ? initialStatus['providerId']
        : '';
    expect(providerId.length).toBeGreaterThan(0);

    // Multi-extension isolation: targeting another providerId is ignored.
    expect(
      await sendMarketplaceBridge(
        market,
        { type: 'adapter.status', adapterId: 'fixture-adapter' },
        { providerId: 'unrelated-provider', timeoutMs: 300 },
      ),
    ).toEqual({ channel: 'timeout' });

    // The grant screen opens without visiting Settings or fetching a package.
    expect(
      await sendMarketplaceBridge(
        market,
        {
          type: 'adapter.offer',
          url: `${marketplace.origin}${release.packagePath}`,
          name: 'Fixture Adapter',
        },
        { providerId },
      ),
    ).toMatchObject({
      payload: { ok: false, code: 'HOST_PERMISSION_REQUIRED' },
    });
    expect(marketplace.requests).toHaveLength(0);
    const consent = await reviewFrame(market);
    await expect(
      consent.getByRole('heading', { name: 'Marketplace access' }),
    ).toBeVisible();
    expect(
      await consent.evaluate(
        "chrome.runtime.sendMessage({method:'debug_mode.set',enabled:true})",
      ),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(
      await consent.evaluate(
        "chrome.runtime.sendMessage({method:'panel.read',section:'live'})",
      ),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    const extensionId = new URL(worker.url()).hostname;
    const manager = await context.newPage();
    await manager.goto(`chrome://extensions/?id=${extensionId}`);
    await manager.locator('extensions-manager').waitFor();
    await manager.evaluate(
      `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
    );
    await manager.evaluate(
      `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(extensionId)}, userScriptsAccess: ${schemaVersion !== 1} })`,
    );
    await manager.close();
    await market.bringToFront();
    const allowDownload = consent.getByRole('button', {
      name: 'Allow downloading packages from this marketplace',
    });
    await allowDownload.focus();
    await expect(allowDownload).toBeFocused();
    await allowDownload.click();
    await expect(consent.getByText(/Return to the marketplace/)).toBeVisible();
    // Status probe immediately observes downloadPermission: true.
    expect(
      await sendMarketplaceBridge(
        market,
        { type: 'adapter.status', adapterId: 'fixture-adapter' },
        { providerId },
      ),
    ).toMatchObject({
      payload: { ok: true, downloadPermission: true, installed: null },
    });

    const expectedDownloads = schemaVersion === 2 ? 2 : 1;
    if (schemaVersion === 2) {
      const other = [...marketplace.releases.values()][1];
      if (!other) throw new Error('Missing second release');
      expect(
        await sendMarketplaceBridge(
          market,
          {
            type: 'adapter.offer',
            url: marketplace.origin + other.packagePath,
            name: 'Other Adapter',
          },
          { providerId },
        ),
      ).toMatchObject({ payload: { ok: true, name: 'Other Adapter' } });
      await expect.poll(() => consent.isDetached()).toBe(true);
      const otherReview = await reviewFrame(market);
      await expect(
        otherReview.getByLabel('Marketplace adapter review'),
      ).toContainText('Other Adapter');
      await otherReview
        .getByRole('button', { name: 'Close', exact: true })
        .click();
      await expect.poll(() => otherReview.isDetached()).toBe(true);
    }
    // Offer downloads, verifies SHA-256, opens the in-page dialog and
    // auto-expands the review card without installing anything yet.
    expect(
      await sendMarketplaceBridge(
        market,
        {
          type: 'adapter.offer',
          url: `${marketplace.origin}${release.packagePath}`,
          name: 'Fixture Adapter',
        },
        { providerId, timeoutMs: ADAPTER_OFFER_PAGE_TIMEOUT_MS },
      ),
    ).toMatchObject({
      channel: MARKETPLACE_BRIDGE_CHANNEL,
      direction: 'extension-to-page',
      providerId,
      clientName: 'AgentTabset',
      payload: { ok: true, name: 'Fixture Adapter' },
    });
    expect(marketplace.requests).toHaveLength(expectedDownloads);
    expect(
      await worker.evaluate(
        "chrome.storage.local.get('adapters').then(value => value.adapters)",
      ),
    ).toBeUndefined();

    // H06: second offer while staged is refused.
    expect(
      await sendMarketplaceBridge(
        market,
        {
          type: 'adapter.offer',
          url: `${marketplace.origin}${release.packagePath}`,
          name: 'Fixture Adapter',
        },
        { providerId },
      ),
    ).toMatchObject({
      payload: { ok: false, code: 'ADAPTER_OFFER_BUSY' },
    });

    await expect.poll(() => consent.isDetached()).toBe(true);
    let reviewPage = await reviewFrame(market);

    await expect(
      reviewPage.getByLabel('Marketplace adapter review'),
    ).toBeVisible();
    const beforeClose = await reviewPage.evaluate<string>(
      "chrome.runtime.sendMessage({method:'review.read'}).then(r=>r.data.adapterOfferReview.reviewId)",
    );

    if (schemaVersion === 3) {
      // A page-created copy of the same extension URL has no review session.
      await market.evaluate((url) => {
        const frame = document.createElement('iframe');
        frame.src = url;
        frame.id = 'untrusted';
        document.body.append(frame);
      }, reviewPage.url());
      const copy = await market.locator('#untrusted').elementHandle();
      const untrusted = await copy?.contentFrame();
      if (!untrusted) throw new Error('Missing duplicate frame');
      await untrusted.waitForURL(reviewPage.url());
      expect(
        await untrusted.evaluate(
          "chrome.runtime.sendMessage({method:'review.read'}).catch(()=>null)",
        ),
      ).toBeFalsy();
      await market.evaluate(() =>
        document.getElementById('untrusted')?.remove(),
      );
      await reviewPage
        .getByRole('button', { name: 'Close', exact: true })
        .press('Escape');
    } else {
      await reviewPage
        .getByRole('button', { name: 'Close', exact: true })
        .click();
    }
    await expect.poll(() => reviewPage.isDetached()).toBe(true);
    expect(
      await sendMarketplaceBridge(
        market,
        {
          type: 'adapter.offer',
          url: marketplace.origin + release.packagePath,
          name: 'Fixture Adapter',
        },
        { providerId },
      ),
    ).toMatchObject({ payload: { ok: true, name: 'Fixture Adapter' } });
    reviewPage = await reviewFrame(market);
    await expect(
      reviewPage.getByLabel('Marketplace adapter review'),
    ).toBeVisible();
    expect(
      await reviewPage.evaluate(
        "chrome.runtime.sendMessage({method:'review.read'}).then(r=>r.data.adapterOfferReview.reviewId)",
      ),
    ).not.toBe(beforeClose);
    const review = reviewPage.getByLabel('Marketplace adapter review', {
      exact: true,
    });
    await expect(review).toBeVisible({ timeout: 10000 });
    await expect(reviewPage.getByText('Review offer: Done.')).toHaveCount(0);
    expect(
      await worker.evaluate(
        "chrome.windows.getAll().then(ws=>ws.some(w=>w.type==='popup'))",
      ),
    ).toBe(false);
    await expect(
      review.getByRole('button', { name: 'Install reviewed adapter' }),
    ).toBeInViewport();
    await expect(review.getByText(/Declared tools/)).toContainText('read-only');
    if (pack.manifest.schemaVersion === 3) {
      await expect(review).toContainText(
        pack.manifest.publisher?.publicKey ?? 'missing key',
      );
      await expect(review).toContainText('Declared behavior');
      await expect(review).toContainText('Site grants');
    }
    await expect(review.locator('pre:visible')).toHaveCount(0);
    await market.screenshot({
      path: test.info().outputPath('review.png'),
      fullPage: true,
    });
    await review
      .getByText('Package verification & source', { exact: true })
      .click();
    await review.getByText(/Declared tools/).click();
    await expect(review).toContainText(release.packageDigest);
    await expect(review).toContainText(
      `Downloaded from ${marketplace.origin}${release.packagePath}`,
    );

    if (schemaVersion === 2) {
      await expect(review).toContainText(
        `Exact Adapter origin: ${MARKETPLACE_LOOPBACK_ORIGIN}`,
      );
      await expect(review).toContainText(
        'Chrome site access (all ports): http://127.0.0.1/*',
      );
      await expect(review).toContainText('^/browse/[^/]+$');
    }

    const popups = review.getByRole('checkbox', {
      name: /Allow pop-ups and new tabs/,
    });
    await expect(popups).not.toBeChecked();
    const popupSetting = () =>
      worker.evaluate(
        `chrome.contentSettings.popups.get({ primaryUrl: ${JSON.stringify(marketplace.origin)} })`,
      );
    if (schemaVersion === 2) {
      await popups.check();
      expect(await popupSetting()).toMatchObject({ setting: 'block' });
    }
    // Confirm directly in the review dialog before opening any settings UI.
    expect(context.pages().some((p) => p.url().includes('/options.html'))).toBe(
      false,
    );
    await review
      .getByRole('button', { name: 'Install reviewed adapter', exact: true })
      .click();
    await expect(reviewPage.getByRole('status')).toContainText(
      'Adapter installed',
    );
    await expect(reviewPage.getByRole('status')).toContainText(
      'Fixture Adapter',
    );
    await expect(reviewPage.getByRole('button', { name: 'Done' })).toHaveCount(
      0,
    );
    await expect(review).toHaveCount(0);
    if (schemaVersion === 1) {
      await expect(
        reviewPage.getByText(/enable Allow User Scripts/),
      ).toBeVisible();
      await reviewPage
        .getByRole('button', { name: 'Close', exact: true })
        .click();
    } else {
      await expect.poll(() => reviewPage.evaluate(() => innerHeight)).toBe(48);
    }
    await expect
      .poll(() => reviewPage.isDetached(), { timeout: 5000 })
      .toBe(true);
    expect(context.pages().some((p) => p.url().includes('/options.html'))).toBe(
      false,
    );
    const managementPanel = await context.newPage();
    await managementPanel.goto(
      `chrome-extension://${extensionId}/sidepanel.html`,
    );
    const settings = await openSettings(managementPanel);
    await settings.getByRole('link', { name: 'Adapters', exact: true }).click();
    const installed = settings.getByLabel('Installed fixture-adapter', {
      exact: true,
    });
    await expect(installed).toHaveAttribute('data-integrity', 'verified', {
      timeout: 10000,
    });
    if (schemaVersion === 2)
      await expect.poll(popupSetting).toMatchObject({ setting: 'allow' });
    await installed.getByRole('button', { name: /^Details/ }).click();
    await expect(installed.getByRole('dialog')).toContainText(
      'Integrity: verified',
    );
    await expect(installed.getByRole('dialog')).not.toContainText(
      'Package SHA-256:',
    );
    await managementPanel.evaluate(
      "chrome.storage.local.set({'debug-mode':true})",
    );
    await expect(
      installed.getByText(`Package SHA-256: ${release.packageDigest}`),
    ).toBeVisible();

    const stored = parse(
      AdapterStoreSchema,
      await worker.evaluate(
        "chrome.storage.local.get('adapters').then(value => value.adapters)",
      ),
    );
    expect(stored.version).toBe(2);
    expect(stored.adapters[0]?.manifest.schemaVersion).toBe(schemaVersion);
    expect(stored.adapters[0]?.provenance).toEqual({
      kind: 'marketplace',
      origin: marketplace.origin,
      packagePath: release.packagePath,
    });

    // H13: detail page now observes installed version, digest and enabled state.
    expect(
      await sendMarketplaceBridge(
        market,
        { type: 'adapter.status', adapterId: 'fixture-adapter' },
        { providerId },
      ),
    ).toMatchObject({
      payload: {
        ok: true,
        downloadPermission: true,
        installed: {
          version: release.pack.manifest.version,
          packageDigest: release.packageDigest,
          enabled: true,
        },
      },
    });

    // Disabling the adapter is reflected by the next status probe.
    await installed
      .getByRole('button', { name: 'Disable', exact: true })
      .click();
    await expect(installed).toContainText('Disabled', { timeout: 10000 });
    await installed.getByRole('button', { name: 'Close', exact: true }).click();
    expect(
      await sendMarketplaceBridge(
        market,
        { type: 'adapter.status', adapterId: 'fixture-adapter' },
        { providerId },
      ),
    ).toMatchObject({
      payload: {
        ok: true,
        downloadPermission: true,
        installed: {
          version: release.pack.manifest.version,
          packageDigest: release.packageDigest,
          enabled: false,
        },
      },
    });

    await settings.getByRole('link', { name: 'Advanced', exact: true }).click();
    const download = settings.getByRole('region', {
      name: 'Marketplace download',
      exact: true,
    });
    // Revoking the host grant must block offers even without a Settings toggle.
    await settings.evaluate(
      "chrome.permissions.remove({origins:['http://127.0.0.1/*']})",
    );
    await expect(
      download.getByRole('button', {
        name: 'Allow downloads',
        exact: true,
      }),
    ).toBeVisible({ timeout: 10000 });
    expect(
      await sendMarketplaceBridge(
        market,
        { type: 'adapter.status', adapterId: 'fixture-adapter' },
        { providerId },
      ),
    ).toMatchObject({
      payload: { ok: true, downloadPermission: false },
    });
    expect(
      await sendMarketplaceBridge(
        market,
        {
          type: 'adapter.offer',
          url: `${marketplace.origin}${release.packagePath}`,
          name: 'Fixture Adapter',
        },
        { providerId },
      ),
    ).toMatchObject({
      payload: { ok: false, code: 'HOST_PERMISSION_REQUIRED' },
    });
    expect(marketplace.requests).toHaveLength(expectedDownloads);
    if (schemaVersion === 1) {
      // Reload with a granted detail tab open: the injected bridge asks the worker
      // which market is active before its startup promise can resolve.
      const extensions = await context.newPage();
      await extensions.goto(`chrome://extensions/?id=${extensionId}`);
      await extensions.locator('extensions-manager').waitFor();
      await extensions.evaluate(
        `chrome.developerPrivate.addHostPermission(${JSON.stringify(extensionId)}, 'http://127.0.0.1/*')`,
      );
      await extensions.evaluate(
        'chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })',
      );
      const restarted = context.waitForEvent('serviceworker', {
        timeout: 15000,
      });
      await extensions.evaluate(
        `chrome.developerPrivate.reload(${JSON.stringify(extensionId)})`,
      );
      await restarted;
      const fresh = await context.newPage();
      await fresh.goto(`chrome-extension://${extensionId}/sidepanel.html`);
      await expect(
        fresh.getByRole('heading', { name: 'No tasks yet.' }),
      ).toBeVisible({
        timeout: 8000,
      });
      const options = await openSettings(fresh);
      await expect(options.getByLabel('Diagnostic results')).toBeVisible();
      await options
        .getByRole('link', { name: 'Adapters', exact: true })
        .click();
      await expect(options.locator('#section-adapters')).toContainText(
        'Fixture Adapter',
      );
      await options
        .getByRole('link', { name: 'Site access', exact: true })
        .click();
      await expect(
        options.getByRole('heading', { name: 'Site access' }),
      ).toBeVisible();
    }
  } finally {
    await context.close();
    await marketplace.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('Marketplace loopback dev handoff → status probe → auto-review → installed provenance', () =>
  loopbackHandoff(1));
test('Marketplace loopback dev handoff → v2 scope review and installed provenance', () =>
  loopbackHandoff(2));

test('Marketplace loopback dev handoff → signed V3 review and integrity', () =>
  loopbackHandoff(3));

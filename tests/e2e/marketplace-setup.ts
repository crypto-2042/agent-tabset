import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { cp, readFile, writeFile } from 'node:fs/promises';
import {
  DEV_MARKET_TEST_EXTENSION,
  DEV_MARKET_WITH_POPUP_PERMISSION,
  MARKETPLACE_BUILD_ORIGIN,
  MARKETPLACE_LOOPBACK_ORIGIN,
  marketplaceFixtureRoot,
} from './marketplace-build.js';

export default async function globalSetup(): Promise<void> {
  // Build fixtures directly into test-only paths. Browser tests never replace
  // the unpacked extension that a developer has installed.
  for (const origin of [
    undefined,
    MARKETPLACE_BUILD_ORIGIN,
    MARKETPLACE_LOOPBACK_ORIGIN,
  ]) {
    await promisify(execFile)(
      'pnpm',
      ['--filter', '@agent-tabset/extension', 'build'],
      {
        cwd: resolve('.'),
        env: {
          ...process.env,
          AGENT_TABSET_E2E_OUT_DIR: resolve(marketplaceFixtureRoot(origin)),
          AGENT_TABSET_OFFER_ORIGINS: origin ?? '',
          AGENT_TABSET_MANIFEST_KEY:
            origin === undefined ? 'default' : 'dev-market',
        },
      },
    );
  }
  // Headless Chrome cannot accept the extension permission dialog. Use the same
  // build with contentSettings already approved for the site grant UI scenarios.
  await cp(DEV_MARKET_TEST_EXTENSION, DEV_MARKET_WITH_POPUP_PERMISSION, {
    recursive: true,
    force: true,
  });
  const manifestPath = resolve(
    DEV_MARKET_WITH_POPUP_PERMISSION,
    'manifest.json',
  );
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    permissions: string[];
    optional_permissions?: string[];
  };
  manifest.permissions.push('contentSettings');
  delete manifest.optional_permissions;
  await writeFile(manifestPath, JSON.stringify(manifest));
}

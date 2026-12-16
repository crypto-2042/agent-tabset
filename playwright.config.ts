import { defineConfig } from '@playwright/test';
import {
  browserBaselines,
  browserExecutable,
} from './scripts/browser-baselines.js';

export default defineConfig({
  testDir: './tests/e2e',
  // Build Marketplace and legacy-identity fixtures outside the installed extension folder.
  globalSetup: './tests/e2e/marketplace-setup.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  projects: [
    {
      name: 'adapter-chrome-140',
      testMatch: [
        '**/appearance.test.ts',
        '**/adapter.test.ts',
        '**/marketplace.test.ts',
        '**/multi-agent.test.ts',
        '**/extension.test.ts',
        '**/popup.test.ts',
        '**/panel-performance.test.ts',
        '**/pairing.test.ts',
      ],
      metadata: { chromeMajor: browserBaselines.adapter.major },
      use: { launchOptions: { executablePath: browserExecutable('adapter') } },
    },
    {
      name: 'native-chrome-' + browserBaselines.native.major,
      metadata: { chromeMajor: browserBaselines.native.major },
      use: { launchOptions: { executablePath: browserExecutable('native') } },
    },
  ],
});

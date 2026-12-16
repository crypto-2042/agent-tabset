import { resolve } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import { DEV_MARKET_TEST_EXTENSION } from './marketplace-build.js';
import { testBrowserExecutable, verifyTestBrowser } from './browser.js';
import { openSettings, readyWorker } from './panel-helpers.js';

test('language and theme follow Settings across extension pages', async () => {
  const path = resolve(DEV_MARKET_TEST_EXTENSION);
  const context = await chromium.launchPersistentContext('', {
    executablePath: testBrowserExecutable(),
    headless: true,
    args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`],
  });
  try {
    verifyTestBrowser(context);
    const worker = await readyWorker(context);
    const panel = await context.newPage();
    await panel.goto(new URL('/sidepanel.html', worker.url()).href);
    const settings = await openSettings(panel);
    await settings.getByRole('link', { name: 'Language and theme' }).click();
    await expect(
      settings.getByRole('combobox', { name: 'Language', exact: true }),
    ).toHaveValue('en');
    await expect(
      settings.getByRole('combobox', { name: 'Theme', exact: true }),
    ).toHaveValue('system');
    await panel.emulateMedia({ colorScheme: 'dark' });
    await expect(panel.locator('html')).toHaveCSS('color-scheme', 'dark');
    await settings
      .getByRole('combobox', { name: 'Language', exact: true })
      .selectOption('zh-CN');
    await expect(
      panel.getByRole('heading', { name: '任务', exact: true }),
    ).toBeVisible();
    await settings
      .getByRole('combobox', { name: '主题', exact: true })
      .selectOption('light');
    await expect(panel.locator('html')).toHaveCSS('color-scheme', 'light');
    await settings.reload();
    await expect(
      settings.getByRole('combobox', { name: '主题', exact: true }),
    ).toHaveValue('light');
    await settings
      .getByRole('combobox', { name: '主题', exact: true })
      .selectOption('dark');
    await panel.emulateMedia({ colorScheme: 'light' });
    await expect(panel.locator('html')).toHaveCSS('color-scheme', 'dark');
    for (const page of ['popup', 'review']) {
      const view = await context.newPage();
      await view.goto(new URL('/' + page + '.html', worker.url()).href);
      await expect(view.locator('html')).toHaveAttribute('lang', 'zh-CN');
      await expect(view.locator('html')).toHaveCSS('color-scheme', 'dark');
    }
    await settings
      .getByRole('combobox', { name: '主题', exact: true })
      .selectOption('system');
    await expect(panel.locator('html')).toHaveCSS('color-scheme', 'light');
    await settings
      .getByRole('combobox', { name: '语言', exact: true })
      .selectOption('en');
    await expect(
      panel.getByRole('heading', { name: 'Tasks', exact: true }),
    ).toBeVisible();
    await panel.evaluate(() => {
      localStorage.setItem('language', 'bad');
      localStorage.setItem('theme', 'bad');
    });
    await settings.reload();
    await expect(
      settings.getByRole('combobox', { name: 'Language', exact: true }),
    ).toHaveValue('en');
    await expect(
      settings.getByRole('combobox', { name: 'Theme', exact: true }),
    ).toHaveValue('system');
  } finally {
    await context.close();
  }
});

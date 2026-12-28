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
    await settings.getByRole('link', { name: 'About' }).click();
    const about = settings.locator('#section-about');
    const version = await worker.evaluate<string>(
      'chrome.runtime.getManifest().version',
    );
    await expect(about).toContainText('v' + version);
    await expect(about.locator('img')).toHaveJSProperty('naturalWidth', 64);
    await settings.getByRole('link', { name: 'Advanced' }).click();
    await expect(
      settings.getByRole('button', { name: 'Open side panel' }).locator('svg'),
    ).toBeVisible();
    await expect(settings.locator('.settings-body > section > h2')).toHaveText([
      'Tab activation',
      'Marketplace download',
      'Debug mode',
    ]);
    const separate = settings.getByLabel(
      'Use a separate window for new AI tasks',
    );
    await expect(separate).toHaveRole('switch');
    await expect(separate).not.toBeChecked();
    await separate.click();
    await expect(separate).toBeChecked();
    const split = settings.getByLabel('Separate windows by assistant session');
    await expect(split).toHaveRole('switch');
    await split.click();
    await expect(split).toBeChecked();
    expect(
      await settings.evaluate(
        "chrome.runtime.sendMessage({method:'workspace.restore',taskId:crypto.randomUUID(),pages:['https://example.test/']})",
      ),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    await expect
      .poll(() => settings.evaluate("chrome.storage.local.get('ai-window')"))
      .toMatchObject({ 'ai-window': true });
    expect(
      await panel.evaluate(
        "chrome.runtime.sendMessage({method:'ai_window.set',enabled:false})",
      ),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    const mode = settings.getByLabel('When running tools');
    await expect(mode).toHaveValue('smart');
    const activation = settings.locator('#section-tab-activation');
    const height = await activation.evaluate((section) => section.clientHeight);
    await mode.selectOption('background');
    await expect(mode).toHaveAttribute('aria-busy', 'false');
    await expect(activation.locator('[role=status]')).toHaveCount(0);
    expect(await activation.evaluate((section) => section.clientHeight)).toBe(
      height,
    );
    await expect(settings.getByText(/Leave the selected tab/)).toBeVisible();
    await settings.reload();
    await expect(separate).toBeChecked();
    await expect(mode).toHaveValue('background');
    expect(
      await panel.evaluate(
        "chrome.runtime.sendMessage({method:'tab_activation.set',mode:'always'})",
      ),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    await mode.selectOption('always');
    await expect(settings.getByText(/Activate the target tab/)).toBeVisible();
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
    await settings.getByRole('link', { name: '关于' }).click();
    await settings.reload();
    await expect(about.getByRole('link', { name: '发行说明' })).toHaveAttribute(
      'href',
      'https://github.com/crypto-2042/agent-tabset/releases',
    );
    await settings.getByRole('link', { name: '语言与主题' }).click();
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
    await settings.evaluate(() => {
      window.location.hash = '#section-about';
    });
    await expect(settings.locator('#section-about')).toBeVisible();
    await settings.setViewportSize({ width: 375, height: 760 });
    const navigation = settings.locator('.settings-summary');
    await expect(navigation).toHaveCSS('display', 'flex');
    await expect
      .poll(() =>
        navigation.evaluate((nav) => {
          const current = nav.querySelector('[aria-current="page"]');
          if (!current) return false;
          const navBox = nav.getBoundingClientRect();
          const currentBox = current.getBoundingClientRect();
          return (
            currentBox.left >= navBox.left && currentBox.right <= navBox.right
          );
        }),
      )
      .toBe(true);
    expect(
      await settings.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  } finally {
    await context.close();
  }
});

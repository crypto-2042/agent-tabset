import { expect, test } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';

export function testBrowserExecutable(): string {
  const path = test.info().project.use.launchOptions?.executablePath;
  if (!path)
    throw new Error('Select a configured browser compatibility project.');
  return path;
}
export function verifyTestBrowser(context: BrowserContext): void {
  const major: unknown = test.info().project.metadata['chromeMajor'];
  if (typeof major !== 'number')
    throw new Error('Missing browser version expectation.');
  expect(context.browser()?.version()).toMatch(new RegExp(`^${major}\\.`));
}

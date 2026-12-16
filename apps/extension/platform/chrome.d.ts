import type { Browser } from 'wxt/browser';

declare global {
  const chrome: typeof Browser;
}

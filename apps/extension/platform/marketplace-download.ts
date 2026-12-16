// User-controlled Settings preference governing whether the configured marketplace
// may trigger package downloads into memory for review. Combined with Chrome's
// host grant (`chrome.permissions.contains({ origins: [offerPermissionPattern(origin)] })`),
// which can come either from the Marketplace download grant or All-site access.
// Disabling immediately blocks new downloads and pending commits, even when All-site
// access remains enabled. Unreadable storage fails closed.
const KEY = 'marketplace-download-enabled';

export class MarketplaceDownloadStore {
  async get(): Promise<boolean> {
    try {
      const stored = (await chrome.storage.local.get(KEY))[KEY];
      return stored !== false;
    } catch {
      return false;
    }
  }

  async set(enabled: boolean): Promise<void> {
    await chrome.storage.local.set({ [KEY]: enabled });
  }
}

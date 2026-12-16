// Debug mode only changes what the panel renders: raw IDs, schemas, activity and
// transport details. It is a user setting and never grants authority.
const KEY = 'debug-mode';

export class DebugModeStore {
  async get(): Promise<boolean> {
    try {
      return (await chrome.storage.local.get(KEY))[KEY] === true;
    } catch {
      return false;
    }
  }

  async set(enabled: boolean): Promise<void> {
    await chrome.storage.local.set({ [KEY]: enabled });
  }
}

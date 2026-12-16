import type { GatewayStorage } from '../runtime/gateways.js';
export class ChromeGatewayStorage implements GatewayStorage {
  async load(): Promise<unknown> {
    return (await chrome.storage.local.get('gateways'))['gateways'];
  }
  async save(value: unknown): Promise<void> {
    await chrome.storage.local.set({ gateways: value });
  }
}

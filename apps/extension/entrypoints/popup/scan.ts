import {
  runNative,
  parseNativeDiscovery,
} from '../../platform/native-webmcp.js';

export interface ScanTool {
  name: string;
  title?: string;
  description?: string;
  annotations?: {
    debugging?: boolean;
    readOnlyHint?: boolean;
    consequentialHint?: boolean;
    untrustedContentHint?: boolean;
  };
}

export type Scan =
  { ok: true; origin: string; tools: ScanTool[] } | { ok: false; code: string };

export async function activeTab() {
  const [current] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (current) return current;
  const [focused] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  return focused;
}

export async function scanPage(tabId: number): Promise<Scan> {
  try {
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: runNative,
      args: [{ kind: 'preview' }],
    });
    const result = parseNativeDiscovery(injected?.result);
    return result.ok
      ? { ok: true, origin: result.origin, tools: result.tools }
      : { ok: false, code: result.code };
  } catch {
    return { ok: false, code: 'WEBMCP_UNAVAILABLE' };
  }
}

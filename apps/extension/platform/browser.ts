import {
  parse,
  RuntimeFailure,
  RuntimeTabSchema,
  TabActivationSchema,
  WebUrlSchema,
  safeParse,
} from '@agent-tabset/protocol';
import type {
  AdapterRisk,
  ClientType,
  RuntimeTab,
} from '@agent-tabset/protocol';

import type { Browser } from 'wxt/browser';
import type { BrowserTab, BrowserWorkspace } from '../runtime/ports.js';

// Chrome group titles are plain text. Never use a visible label for ownership.
const MARKS: Record<ClientType, string> = {
  'claude-code': 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  dsh: 'DSH',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
  windsurf: 'Windsurf',
  copilot: 'Copilot',
  cline: 'Cline',
  'roo-code': 'Roo',
  zed: 'Zed',
  opencode: 'OpenCode',
  codebuddy: 'CodeBuddy',
  workbuddy: 'WorkBuddy',
  zcode: 'ZCode',
  qoder: 'Qoder',
  aider: 'Aider',
  amp: 'Amp',
  kiro: 'Kiro',
  trae: 'Trae',
  qwen: 'Qwen',
  augment: 'Augment',
  jetbrains: 'JetBrains',
  continue: 'Continue',
  goose: 'Goose',
  warp: 'Warp',
  manus: 'Manus',
  openclaw: 'OpenClaw',
  unknown: 'AI',
};
// Count legacy group titles until those tabs are closed.
const marks = new Set([
  ...Object.values(MARKS),
  ...'✳ ⬡ ◩ DS ✦ AG ≈ CP CL RC Z ▣ CB ZC Q A ϟ K T QW AU JB » G W M OC'.split(
    ' ',
  ),
]);

// pendingUrl wins while a navigation is in flight, but an empty value must not
// hide the committed URL.
function navigationTarget(tab: {
  pendingUrl?: string | undefined;
  url?: string | undefined;
}): string {
  if (tab.pendingUrl !== undefined && tab.pendingUrl !== '')
    return tab.pendingUrl;
  return tab.url ?? '';
}

export function workspaceTitle(
  agent: ClientType,
  groups: { title?: string }[],
): string {
  const used = new Set<number>();
  for (const { title } of groups) {
    const match = /^(\S+) ([1-9]\d*)$/.exec(title ?? '');
    if (match?.[1] && marks.has(match[1])) used.add(Number(match[2]));
  }
  let number = 1;
  while (used.has(number)) number++;
  return `${MARKS[agent]} ${number}`;
}

function browserTab(tab: Browser.tabs.Tab, tabId: number): BrowserTab {
  const url = safeParse(WebUrlSchema, tab.url);
  const current = parse(RuntimeTabSchema, {
    tabId,
    groupId: tab.groupId,
    windowId: tab.windowId,
    ...(url.success ? { url: url.output } : {}),
    ...(tab.title ? { title: tab.title.slice(0, 200) } : {}),
  });
  const browser: BrowserTab = {
    ...current,
    ...(tab.openerTabId === undefined ? {} : { openerTabId: tab.openerTabId }),
    ...(tab.pinned ? { pinned: true as const } : {}),
  };
  // pendingUrl signals a navigation in progress. Only the committed URL
  // belongs in the runtime tab used for permissions and discovery.
  if (!url.success && safeParse(WebUrlSchema, tab.pendingUrl).success)
    return { ...browser, navigationPending: true };
  return browser;
}

export async function readTabActivation() {
  const stored = await chrome.storage.local
    .get('tab-activation')
    .catch(() => ({}));
  const result = safeParse(
    TabActivationSchema,
    Reflect.get(stored, 'tab-activation'),
  );
  return result.success ? result.output : 'smart';
}

export async function readAiWindow() {
  return (await chrome.storage.local.get('ai-window'))['ai-window'] === true;
}

export async function readSplitWindows() {
  return (
    (await chrome.storage.local.get('split-windows'))['split-windows'] === true
  );
}
async function openInAiWindow(url: string, owner?: string) {
  const key =
    owner && (await readSplitWindows())
      ? 'ai-window-id:' + owner
      : 'ai-window-id';
  return navigator.locks.request('ai-window', async () => {
    const id: unknown = (await chrome.storage.session.get(key))[key];
    if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) {
      const existing = await chrome.windows.get(id).catch(() => undefined);
      if (existing?.type === 'normal' && !existing.incognito)
        return chrome.tabs.create({ url, windowId: id, active: false });
    }
    const win = await chrome.windows.create({
      url,
      focused: false,
      type: 'normal',
    });
    const tab = win?.tabs?.[0];
    if (!tab || win?.id === undefined)
      throw new RuntimeFailure('INTERNAL_ERROR');
    await chrome.storage.session.set({ [key]: win.id });
    return tab;
  });
}

export class ChromeWorkspace implements BrowserWorkspace {
  async list(): Promise<BrowserTab[]> {
    const tabs = await chrome.tabs.query({});
    return tabs.flatMap((tab) => {
      if (tab.id === undefined) return [];
      return [browserTab(tab, tab.id)];
    });
  }
  async open(
    url: string,
    agent: ClientType,
    groupId?: number,
    owner?: string,
  ): Promise<RuntimeTab> {
    const existing =
      groupId === undefined ? undefined : await chrome.tabGroups.get(groupId);
    const target = parse(WebUrlSchema, url);
    const created =
      !existing && (await readAiWindow())
        ? await openInAiWindow(target, owner)
        : await chrome.tabs.create({
            url: target,
            active: false,
            ...(existing ? { windowId: existing.windowId } : {}),
          });
    if (created.id === undefined) throw new RuntimeFailure('INTERNAL_ERROR');
    try {
      const group = await chrome.tabs.group({
        tabIds: [created.id],
        ...(groupId === undefined
          ? { createProperties: { windowId: created.windowId } }
          : { groupId }),
      });
      if (groupId === undefined)
        await chrome.tabGroups.update(group, {
          title: workspaceTitle(agent, await chrome.tabGroups.query({})),
        });
      return parse(RuntimeTabSchema, {
        tabId: created.id,
        windowId: created.windowId,
        groupId: group,
        url,
      });
    } catch (error) {
      await chrome.tabs.remove(created.id);
      throw error;
    }
  }
  async close(tabId: number, expectedGroupId?: number): Promise<void> {
    if (
      expectedGroupId !== undefined &&
      (await chrome.tabs.get(tabId)).groupId !== expectedGroupId
    )
      throw new RuntimeFailure('TAB_NOT_OWNED');
    await chrome.tabs.remove(tabId);
  }
  async requiresActivation(risk: AdapterRisk) {
    const mode = await readTabActivation();
    return mode === 'always' || (mode === 'smart' && risk !== 'READ');
  }
  async focus(
    tabId: number,
    expectedGroupId: number,
    reason: 'explicit' | AdapterRisk,
    canActivate = true,
  ): Promise<boolean | undefined> {
    const activate =
      reason === 'explicit' || (await this.requiresActivation(reason));
    const tab = await chrome.tabs.get(tabId);
    if (tab.groupId !== expectedGroupId)
      throw new RuntimeFailure('TAB_NOT_OWNED');
    if (!activate) return tab.active;
    // The mode may have changed since queue admission. Never steal another call's foreground slot.
    if (!canActivate) throw new RuntimeFailure('RESOURCE_LIMIT');
    const selected = tab.active
      ? tab
      : await chrome.tabs.update(tabId, { active: true });
    if (reason === 'explicit')
      await chrome.windows.update(tab.windowId, { focused: true });
    return selected?.active;
  }
  watchOpenedTab(source: RuntimeTab) {
    const candidates = new Set<number>();
    const created: Parameters<typeof chrome.tabs.onCreated.addListener>[0] = (
      tab,
    ) => {
      if (tab.openerTabId === source.tabId && tab.windowId === source.windowId)
        if (tab.id !== undefined) candidates.add(tab.id);
    };
    chrome.tabs.onCreated.addListener(created);
    return {
      next: () =>
        candidates.size === 1 ? candidates.values().next().value : undefined,
      stop: () => chrome.tabs.onCreated.removeListener(created),
    };
  }
  async groupOpenedTab(
    source: RuntimeTab,
    tabId: number,
    mode?: 'follow' | 'group',
  ): Promise<BrowserTab | undefined> {
    const [opener, tab] = await Promise.all([
      chrome.tabs.get(source.tabId),
      chrome.tabs.get(tabId),
    ]);
    if (
      (mode === 'group'
        ? tab.groupId !== source.groupId || source.groupId < 0
        : tab.openerTabId !== source.tabId) ||
      opener.groupId !== source.groupId ||
      opener.windowId !== source.windowId ||
      tab.windowId !== source.windowId ||
      tab.pinned ||
      (tab.groupId !== source.groupId &&
        tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)
    )
      return undefined;
    // Recheck the target after tabs.query. Only the invocation watcher can
    // follow a newly created blank tab before navigation starts.
    const target = navigationTarget(tab);
    const blank = target === '' || target === 'about:blank';
    if (
      !(mode === 'follow' && blank) &&
      !safeParse(WebUrlSchema, target).success
    )
      return undefined;
    const group =
      tab.groupId === source.groupId
        ? source.groupId
        : await chrome.tabs.group({ tabIds: [tabId], groupId: source.groupId });
    if (group !== source.groupId) return undefined;
    return browserTab({ ...tab, groupId: group }, tabId);
  }
  async hasPermission(url: string): Promise<boolean> {
    return chrome.permissions.contains({
      origins: [`${new URL(parse(WebUrlSchema, url)).origin}/*`],
    });
  }
  async grantedOrigins(): Promise<string[]> {
    const all = await chrome.permissions.getAll();
    return all.origins ?? [];
  }
}

import { expect, it, vi } from 'vitest';
import { ChromeWorkspace, workspaceTitle } from './browser.js';

it('shares workspace numbers across agents and reuses the first free number', () => {
  const groups = [
    { title: 'CB 1' },
    { title: '✳ 3' },
    { title: 'Design 2' },
    {},
  ];
  expect(workspaceTitle('qoder', groups)).toBe('Qoder 2');
  expect(workspaceTitle('workbuddy', groups)).toBe('WorkBuddy 2');
  expect(workspaceTitle('codebuddy', groups)).toBe('CodeBuddy 2');
  expect(workspaceTitle('codex', [{ title: 'CodeBuddy 1' }])).toBe('Codex 2');
  expect(workspaceTitle('unknown', groups)).toBe('AI 2');
  expect(workspaceTitle('opencode', [...groups, { title: 'Qoder 2' }])).toBe(
    'OpenCode 4',
  );
  expect(workspaceTitle('zcode', [])).toBe('ZCode 1');
});

it('declines ambiguous opener candidates and ignores other windows', () => {
  let emit:
    | ((tab: { id: number; openerTabId: number; windowId: number }) => void)
    | undefined;
  const removeListener = vi.fn();
  vi.stubGlobal('chrome', {
    tabs: {
      onCreated: {
        addListener: (fn: typeof emit) => {
          emit = fn;
        },
        removeListener,
      },
    },
  });
  try {
    const watcher = new ChromeWorkspace().watchOpenedTab({
      tabId: 4,
      windowId: 1,
      groupId: 2,
    });
    emit?.({ id: 7, openerTabId: 4, windowId: 2 });
    expect(watcher.next()).toBeUndefined();
    emit?.({ id: 8, openerTabId: 4, windowId: 1 });
    expect(watcher.next()).toBe(8);
    emit?.({ id: 9, openerTabId: 4, windowId: 1 });
    expect(watcher.next()).toBeUndefined();
    watcher.stop();
    expect(removeListener).toHaveBeenCalledWith(emit);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('rechecks both group members without moving an openerless tab back', async () => {
  const source = { tabId: 1, groupId: 5, windowId: 2 };
  const anchor = { id: 1, groupId: 5, windowId: 2 };
  const target = {
    id: 2,
    groupId: 5,
    windowId: 2,
    url: 'https://example.test/',
  };
  const group = vi.fn();
  vi.stubGlobal('chrome', {
    tabGroups: { TAB_GROUP_ID_NONE: -1 },
    tabs: {
      get: (id: number) => Promise.resolve(id === 1 ? anchor : target),
      group,
    },
  });
  try {
    const browser = new ChromeWorkspace();
    const check = () => browser.groupOpenedTab(source, 2, 'group');
    expect(await check()).toMatchObject({ tabId: 2, groupId: 5 });
    target.groupId = -1;
    expect(await check()).toBeUndefined();
    target.groupId = 5;
    anchor.groupId = 6;
    expect(await check()).toBeUndefined();
    expect(group).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('groups a blank opener tab before its URL commits', async () => {
  const group = vi.fn().mockResolvedValue(5);
  vi.stubGlobal('chrome', {
    tabGroups: { TAB_GROUP_ID_NONE: -1 },
    tabs: {
      get: vi.fn((tabId: number) =>
        Promise.resolve(
          tabId === 1
            ? { id: 1, groupId: 5, windowId: 2, pinned: false }
            : {
                id: 2,
                openerTabId: 1,
                groupId: -1,
                windowId: 2,
                pinned: false,
                url: '',
              },
        ),
      ),
      group,
    },
  });
  try {
    const browser = new ChromeWorkspace();
    const source = { tabId: 1, groupId: 5, windowId: 2 };
    // The target can become blank between tabs.query and tabs.get.
    expect(await browser.groupOpenedTab(source, 2)).toBeUndefined();
    expect(group).not.toHaveBeenCalled();
    const tab = await browser.groupOpenedTab(source, 2, 'follow');
    expect(group).toHaveBeenCalledWith({ tabIds: [2], groupId: 5 });
    expect(tab).toEqual({ tabId: 2, groupId: 5, windowId: 2, openerTabId: 1 });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('declines an extension page even when the browser reports an opener', async () => {
  const group = vi.fn();
  vi.stubGlobal('chrome', {
    tabGroups: { TAB_GROUP_ID_NONE: -1 },
    tabs: {
      get: vi.fn((tabId: number) =>
        Promise.resolve(
          tabId === 1
            ? { id: 1, groupId: 5, windowId: 2, pinned: false }
            : {
                id: 2,
                openerTabId: 1,
                groupId: -1,
                windowId: 2,
                pinned: false,
                url: 'chrome-extension://abc/sidepanel.html',
              },
        ),
      ),
      group,
    },
  });
  try {
    expect(
      await new ChromeWorkspace().groupOpenedTab(
        { tabId: 1, groupId: 5, windowId: 2 },
        2,
      ),
    ).toBeUndefined();
    expect(group).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('selects tabs according to policy and raises a window only on explicit focus', async () => {
  const select = vi.fn().mockResolvedValue({ active: true });
  const raise = vi.fn();
  let mode = 'smart';
  vi.stubGlobal('chrome', {
    storage: {
      local: { get: () => Promise.resolve({ 'tab-activation': mode }) },
    },
    tabs: {
      get: () => Promise.resolve({ groupId: 2, windowId: 3, active: false }),
      update: select,
    },
    windows: { update: raise },
  });
  try {
    const browser = new ChromeWorkspace();
    expect(await browser.focus(1, 2, 'READ')).toBe(false);
    expect(select).not.toHaveBeenCalled();
    expect(await browser.focus(1, 2, 'WRITE')).toBe(true);
    await browser.focus(1, 2, 'CONSEQUENTIAL');
    expect(select).toHaveBeenCalledTimes(2);
    mode = 'always';
    await browser.focus(1, 2, 'READ');
    expect(select).toHaveBeenCalledTimes(3);
    mode = 'background';
    await browser.focus(1, 2, 'WRITE');
    await browser.focus(1, 2, 'CONSEQUENTIAL');
    await expect(browser.focus(1, 4, 'READ')).rejects.toMatchObject({
      code: 'TAB_NOT_OWNED',
    });
    expect(select).toHaveBeenCalledTimes(3);
    expect(raise).not.toHaveBeenCalled();
    await browser.focus(1, 2, 'explicit');
    expect(select).toHaveBeenCalledWith(1, { active: true });
    expect(raise).toHaveBeenCalledExactlyOnceWith(3, { focused: true });
  } finally {
    vi.unstubAllGlobals();
  }
});

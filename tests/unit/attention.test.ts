import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parse,
  TaskSchema,
  AdapterViewSchema,
  sitePermissionPattern,
  siteGrantFromPattern,
  siteGrantLabel,
  siteGrantPattern,
} from '../../packages/protocol/src/index.js';
import {
  deriveRuntimeAttention,
  RuntimeAttentionController,
} from '../../apps/extension/runtime/attention.js';
import type { AttentionInput } from '../../apps/extension/runtime/attention.js';
import { adapterPackage } from './adapter-support.js';

const task = parse(TaskSchema, {
  id: crypto.randomUUID(),
  title: 'Task',
  owner: { connectionId: crypto.randomUUID(), client: { type: 'unknown' } },
  state: { status: 'RUNNING' },
  createdAt: 1,
  updatedAt: 1,
});

function input(): AttentionInput {
  return {
    tasks: [task],
    session: {
      version: 1,
      tabs: [
        {
          taskId: task.id,
          tabId: 1,
          groupId: 1,
          membership: 'attached',
          attachedAt: 1,
        },
      ],
      tools: [],
    },
    live: [
      {
        tabId: 1,
        groupId: 1,
        windowId: 1,
        url: 'https://example.test/path?secret=x',
      },
    ],
    adapters: [],
    userScriptsAvailable: true,
    hasPermission: () => Promise.resolve(false),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('trusted runtime attention', () => {
  it('derives permission from live owned tabs, excludes detached/unowned tabs, and strips URL paths', async () => {
    const data = input();
    data.live.push({
      tabId: 2,
      groupId: -1,
      windowId: 1,
      url: 'https://private.example/',
    });
    expect((await deriveRuntimeAttention(data)).issues).toEqual([
      {
        kind: 'permission_required',
        taskId: task.id,
        tabId: 1,
        origin: 'https://example.test',
      },
    ]);
    data.session.tabs[0] = {
      taskId: task.id,
      tabId: 1,
      groupId: 1,
      attachedAt: 1,
      membership: 'detached',
    };
    expect((await deriveRuntimeAttention(data)).issues).toEqual([]);
  });

  it('deduplicates permission checks by origin without losing tab-specific issues', async () => {
    const data = input();
    const hasPermission = vi.fn(() => Promise.resolve(false));
    data.hasPermission = hasPermission;
    data.session.tabs.push({
      taskId: task.id,
      tabId: 3,
      groupId: 1,
      attachedAt: 1,
      membership: 'attached',
    });
    data.live.push({
      tabId: 3,
      groupId: 1,
      windowId: 1,
      url: 'https://example.test/other',
    });
    expect((await deriveRuntimeAttention(data)).issues).toHaveLength(2);
    expect(hasPermission).toHaveBeenCalledTimes(1);
  });

  it('derives Adapter integrity and User Scripts issues from verified runtime inputs', async () => {
    const data = input();
    data.tasks = [];
    data.userScriptsAvailable = false;
    data.adapters = [
      parse(AdapterViewSchema, {
        manifest: adapterPackage.manifest,
        provenance: { kind: 'local-import' },
        sourceDigest: 'a'.repeat(64),
        packageDigest: 'b'.repeat(64),
        revision: crypto.randomUUID(),
        installedAt: 1,
        enabled: true,
        integrity: 'failed',
      }),
    ];
    expect((await deriveRuntimeAttention(data)).issues).toEqual([
      { kind: 'adapter_integrity', adapterId: adapterPackage.manifest.id },
      { kind: 'user_scripts_unavailable' },
    ]);
  });

  it('coalesces changes, rejects stale projections, and recovers from input failure', async () => {
    const data = input();
    let finish: (value: AttentionInput) => void = () => {};
    const held = new Promise<AttentionInput>((resolve) => {
      finish = resolve;
    });
    const read = vi
      .fn<() => Promise<AttentionInput>>()
      .mockReturnValueOnce(held)
      .mockResolvedValue({ ...data, tasks: [] });
    const changed = vi.fn();
    const controller = new RuntimeAttentionController(read, changed);
    const first = controller.refresh();
    await Promise.resolve();
    const second = controller.refresh();
    const third = controller.refresh();
    finish(data);
    await Promise.all([first, second, third]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(controller.snapshot().issues).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
    read.mockRejectedValueOnce(new Error('private storage contents'));
    await controller.refresh();
    expect(controller.snapshot()).toEqual({
      source: 'runtime',
      available: false,
      issues: [],
    });
    await controller.readCurrent();
    expect(controller.snapshot().available).toBe(true);
  });

  it('tracks relevant tab changes for active/paused owned tabs', async () => {
    const data = input();
    data.hasPermission = () => Promise.resolve(true);
    const controller = new RuntimeAttentionController(
      () => Promise.resolve(data),
      () => {},
    );
    await controller.refresh();
    expect(controller.snapshot().issues).toEqual([]);
    expect(controller.relevantTab(1)).toBe(true);
    expect(controller.relevantTab(99)).toBe(false);
    const updating = controller.refresh();
    expect(controller.relevantTab(99)).toBe(true);
    await updating;
    expect(controller.relevantTab(99)).toBe(false);
  });

  it('limits site grants to a displayed exact host and never includes a port, path or credentials', () => {
    expect(sitePermissionPattern('https://example.test:8443')).toBe(
      'https://example.test/*',
    );
    for (const origin of [
      'https://u:p@example.test',
      'https://example.test/private?token=x',
      'file:///private',
    ])
      expect(() => sitePermissionPattern(origin)).toThrow();
  });

  it('builds a host-scoped or subdomain-wide grant pattern', () => {
    expect(
      siteGrantPattern({
        protocol: 'https:',
        hostname: 'example.test',
        subdomains: false,
      }),
    ).toBe('https://example.test/*');
    // A leading wildcard covers the host itself and every subdomain, on all ports.
    expect(
      siteGrantPattern({
        protocol: 'https:',
        hostname: 'example.test',
        subdomains: true,
      }),
    ).toBe('https://*.example.test/*');
    expect(
      siteGrantPattern({
        protocol: 'http:',
        hostname: 'localhost',
        subdomains: false,
      }),
    ).toBe('http://localhost/*');
  });

  it('labels a grant by whether it covers subdomains', () => {
    expect(
      siteGrantLabel({
        protocol: 'https:',
        hostname: 'example.test',
        subdomains: true,
      }),
    ).toBe('example.test and subdomains');
    expect(
      siteGrantLabel({
        protocol: 'https:',
        hostname: 'example.test',
        subdomains: false,
      }),
    ).toBe('example.test');
  });

  it('rejects grant inputs that could widen scope beyond a host', () => {
    for (const hostname of [
      '',
      '.example.test',
      'example.test.',
      '*',
      '*.example.test',
      'example.test/path',
      'example.test:8443',
      'exa mple.test',
    ])
      expect(() =>
        siteGrantPattern({ protocol: 'https:', hostname, subdomains: false }),
      ).toThrow();
    // Only HTTP(S) is manageable; other schemes are not site grants.
    expect(() =>
      siteGrantPattern({
        protocol: 'file:' as 'https:',
        hostname: 'example.test',
        subdomains: false,
      }),
    ).toThrow();
  });

  it('round-trips a manageable pattern and ignores anything else', () => {
    for (const [pattern, expected] of [
      [
        'https://example.test/*',
        { protocol: 'https:', hostname: 'example.test', subdomains: false },
      ],
      [
        'https://*.example.test/*',
        { protocol: 'https:', hostname: 'example.test', subdomains: true },
      ],
      [
        'http://localhost/*',
        { protocol: 'http:', hostname: 'localhost', subdomains: false },
      ],
    ] as const)
      expect(siteGrantFromPattern(pattern)).toEqual(expected);
    // Patterns this panel did not create are not presented as manageable grants.
    for (const pattern of [
      'https://example.test:8443/*',
      'https://example.test/private/*',
      '<all_urls>',
      'https://*/*',
      'file:///*',
    ])
      expect(siteGrantFromPattern(pattern)).toBeUndefined();
  });
});

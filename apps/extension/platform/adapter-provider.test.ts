import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AdapterWebMcpProvider,
  userScriptsAvailable,
} from './adapter-provider.js';
import { AdapterRepository } from '../runtime/adapters.js';
import {
  MemoryAdapterStorage,
  adapterPackage,
} from '../../../tests/unit/adapter-support.js';
import {
  parse,
  TaskSchema,
  ToolDescriptorSchema,
  AdapterPackageSchema,
  SessionStoreSchema,
  adapterDigests,
} from '../../../packages/protocol/src/index.js';
import type { AdapterPackage } from '../../../packages/protocol/src/index.js';
import type { RuntimeRepository, BrowserWorkspace } from '../runtime/ports.js';
import type { WebMcpProvider } from '../runtime/webmcp.js';

async function setup(pack: AdapterPackage = adapterPackage) {
  const storage = new MemoryAdapterStorage();
  const adapters = new AdapterRepository(storage);
  await adapters.install(pack, (await adapterDigests(pack)).packageDigest);
  const task = parse(TaskSchema, {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Task',
    owner: {
      connectionId: '22222222-2222-4222-8222-222222222222',
      client: { type: 'unknown' },
    },
    state: { status: 'RUNNING' },
    createdAt: 1,
    updatedAt: 1,
  });
  const tab = {
    tabId: 1,
    groupId: 10,
    windowId: 1,
    url: 'https://example.com/',
  };
  let session = parse(SessionStoreSchema, {
    version: 1,
    tools: [],
    tabs: [
      {
        taskId: task.id,
        tabId: 1,
        groupId: 10,
        attachedAt: 1,
        membership: 'attached',
      },
    ],
  });
  const repository: RuntimeRepository = {
    loadTasks: () => Promise.resolve([task]),
    saveTasks: () => Promise.resolve(),
    loadSession: () => Promise.resolve(session),
    saveSession: (value) => {
      session = value;
      return Promise.resolve();
    },
  };
  let permitted = true;
  const browser: BrowserWorkspace = {
    list: () => Promise.resolve([tab]),
    open: () => Promise.resolve(tab),
    close: () => Promise.resolve(),
    hasPermission: () => Promise.resolve(permitted),
    grantedOrigins: () => Promise.resolve([]),
    focus: () => Promise.resolve(false),
    watchOpenedTab: () => ({ next: () => undefined, stop: () => {} }),
    groupOpenedTab: () => Promise.resolve(undefined),
  };
  const native: WebMcpProvider = {
    discover: () => Promise.resolve([]),
    execute: () => Promise.resolve({ status: 'completed', value: 'native' }),
  };
  const response = {
    ok: true,
    origin: 'https://example.com',
    tools: [
      {
        name: 'read',
        description: 'Read',
        inputSchema: { type: 'object' },
        annotations: {
          readOnlyHint: true,
          consequentialHint: false,
          untrustedContentHint: true,
        },
      },
    ],
  };
  let raw: unknown = response;
  let frameId = 0;
  let documentId = 'document-1';
  const execute = vi.fn(() =>
    Promise.resolve([{ documentId, frameId, result: raw }]),
  );
  vi.stubGlobal('chrome', {
    userScripts: {
      getScripts: vi.fn(() => Promise.resolve([])),
      configureWorld: vi.fn(() => Promise.resolve()),
      resetWorldConfiguration: vi.fn(() => Promise.resolve()),
      execute,
    },
    scripting: {
      executeScript: vi.fn(() =>
        Promise.resolve([
          { documentId: 'document-1', frameId: 0, result: tab.url },
        ]),
      ),
    },
  });
  const provider = new AdapterWebMcpProvider(
    native,
    adapters,
    repository,
    browser,
  );
  return {
    provider,
    native,
    task,
    tab,
    adapters,
    storage,
    session,
    execute,
    response,
    discover: () =>
      provider.discover(task.id, { ...tab }, new AbortController().signal),
    setRaw: (value: unknown) => {
      raw = value;
    },
    setFrame: (value: number) => {
      frameId = value;
    },
    setDocument: (value: string) => {
      documentId = value;
    },
    revoke: () => {
      permitted = false;
    },
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe('adapter provider boundaries', () => {
  it('does not inject a v2 adapter with no applicable tool', async () => {
    const pack = parse(AdapterPackageSchema, {
      manifest: {
        schemaVersion: 2,
        id: 'scoped-adapter',
        name: 'Scoped adapter',
        version: '2.0.0',
        origin: 'https://example.com',
        entry: 'index.js',
        tools: [{ name: 'read', risk: 'READ', pathMatches: '^/browse/[^/]+$' }],
      },
      source: adapterPackage.source,
    });
    const env = await setup(pack);
    expect(await env.discover()).toEqual([]);
    expect(env.execute).not.toHaveBeenCalled();
    env.tab.url = 'https://example.com/browse/ABC-123';
    expect(await env.discover()).toMatchObject([{ name: 'read' }]);
    expect(env.execute).not.toHaveBeenCalled();
  });

  it('isolates adapter errors from valid native tools without suppressing cancellation', async () => {
    const ctx = await setup();
    const native = {
      ...ctx.response.tools[0]!,
      source: 'native' as const,
      id: 'native:test',
      origin: ctx.response.origin,
      documentId: 'document-1',
      taskId: ctx.task.id,
      tabId: 1,
      discoveredAt: 1,
    };
    ctx.native.discover = () =>
      Promise.resolve([parse(ToolDescriptorSchema, native)]);
    ctx.storage.sources.clear();
    const issue = vi.fn();
    const tools = await ctx.provider.discover(
      ctx.task.id,
      ctx.tab,
      new AbortController().signal,
      issue,
    );
    expect(tools).toHaveLength(1);
    expect(tools[0]?.source).toBe('native');
    expect(issue).toHaveBeenCalledWith({
      source: 'adapter',
      adapterId: 'test-adapter',
      code: 'ADAPTER_INTEGRITY_FAILED',
    });
    await expect(
      ctx.provider.discover(ctx.task.id, ctx.tab, AbortSignal.abort()),
    ).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(ctx.execute).not.toHaveBeenCalled();
  });
  it('detects synchronous and asynchronous capability failures', async () => {
    vi.stubGlobal('chrome', {
      userScripts: {
        getScripts: () => {
          throw new Error();
        },
      },
    });
    expect(await userScriptsAvailable()).toBe(false);
    vi.stubGlobal('chrome', {
      userScripts: { getScripts: () => Promise.reject(new Error()) },
    });
    expect(await userScriptsAvailable()).toBe(false);
    vi.stubGlobal('chrome', {});
    expect(await userScriptsAvailable()).toBe(false);
  });
  it('drops untrusted exception names while preserving the adapter failure code', async () => {
    const ctx = await setup();
    const [tool] = await ctx.discover();
    if (!tool) throw new Error('Missing declaration');
    ctx.setRaw({
      ok: false,
      code: 'WEBMCP_EXECUTION_FAILED',
      fault: { stage: 'adapter_init', exception: 'private text' },
    });
    const report = vi.fn();
    await expect(
      ctx.provider.execute(
        ctx.tab,
        tool,
        {},
        new AbortController().signal,
        report,
      ),
    ).rejects.toMatchObject({ code: 'WEBMCP_EXECUTION_FAILED' });
    expect(report).toHaveBeenLastCalledWith('adapter_init', 'Unknown');
    expect(ctx.execute).toHaveBeenCalledTimes(1);
  });

  it('pins injection to an isolated top document and browser-owned adapter identity', async () => {
    const ctx = await setup();
    const tools = await ctx.discover();
    expect(tools).toMatchObject([
      {
        source: 'adapter',
        adapterId: 'test-adapter',
        documentId: 'document-1',
      },
    ]);
    expect(ctx.execute).not.toHaveBeenCalled();
    const tool = tools[0];
    if (!tool) throw new Error('Missing declaration');
    ctx.setRaw({ ok: true, value: 42 });
    await ctx.provider.execute(ctx.tab, tool, {}, new AbortController().signal);
    expect(ctx.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        world: 'USER_SCRIPT',
        target: { tabId: 1, documentIds: ['document-1'] },
      }),
    );
  });
  it.each([
    'undeclared',
    'duplicate',
    'origin',
    'source',
    'oversized',
    'frame',
    'document',
  ])('rejects forged or malformed %s output', async (kind) => {
    const ctx = await setup();
    if (kind === 'undeclared') ctx.response.tools[0]!.name = 'secret';
    if (kind === 'duplicate') ctx.response.tools.push(ctx.response.tools[0]!);
    if (kind === 'origin') ctx.response.origin = 'https://evil.example';
    if (kind === 'source')
      ctx.setRaw({ ...ctx.response, adapterId: 'trusted-adapter' });
    if (kind === 'oversized') ctx.setRaw('x'.repeat(256 * 1024 + 1));
    if (kind === 'frame') ctx.setFrame(1);
    if (kind === 'document') ctx.setDocument('different-document');
    const tool = (await ctx.discover())[0];
    if (!tool) throw new Error('Missing declaration');
    expect(ctx.execute).not.toHaveBeenCalled();
    await expect(
      ctx.provider.execute(ctx.tab, tool, {}, new AbortController().signal),
    ).rejects.toThrow();
  });
  it.each([
    'disabled',
    'removed',
    'tampered',
    'permission',
    'detached',
    'paused',
  ])('blocks %s adapter handles before execution', async (kind) => {
    const ctx = await setup();
    const tool = (await ctx.discover())[0];
    if (!tool) throw new Error('Missing tool');
    ctx.execute.mockClear();
    if (kind === 'disabled') await ctx.adapters.enable('test-adapter', false);
    if (kind === 'removed') await ctx.adapters.remove('test-adapter');
    if (kind === 'tampered') ctx.storage.sources.clear();
    if (kind === 'permission') ctx.revoke();
    if (kind === 'detached') ctx.session.tabs[0]!.membership = 'detached';
    if (kind === 'paused')
      ctx.task.state = { status: 'PAUSED', reason: 'USER_CLOSED_WORKSPACE' };
    await expect(
      ctx.provider.execute(ctx.tab, tool, {}, new AbortController().signal),
    ).rejects.toThrow();
    expect(ctx.execute).not.toHaveBeenCalled();
  });
  it('rejects a result when host permission is revoked during execution', async () => {
    const ctx = await setup();
    const tool = (await ctx.discover())[0];
    if (!tool) throw new Error('Missing tool');
    ctx.execute.mockImplementationOnce(() => {
      ctx.revoke();
      return Promise.resolve([
        {
          documentId: 'document-1',
          frameId: 0,
          result: { ok: true, value: 42 },
        },
      ]);
    });
    await expect(
      ctx.provider.execute(ctx.tab, tool, {}, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'HOST_PERMISSION_REQUIRED' });
  });
  it('honors already cancelled operations without executing source', async () => {
    const ctx = await setup();
    const tool = (await ctx.discover())[0];
    if (!tool) throw new Error('Missing tool');
    ctx.execute.mockClear();
    await expect(
      ctx.provider.execute(ctx.tab, tool, {}, AbortSignal.abort()),
    ).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
    expect(ctx.execute).not.toHaveBeenCalled();
  });
  it('explains an empty discovery from adapter configuration without executing source', async () => {
    const ctx = await setup();
    ctx.execute.mockClear();
    const signal = new AbortController().signal;
    expect(await ctx.provider.explainEmpty(ctx.tab, signal)).toBe('NO_TOOLS');
    await ctx.adapters.enable(adapterPackage.manifest.id, false);
    expect(await ctx.provider.explainEmpty(ctx.tab, signal)).toBe(
      'ADAPTER_DISABLED',
    );
    expect(
      await ctx.provider.explainEmpty(
        { ...ctx.tab, url: 'https://other.test/' },
        signal,
      ),
    ).toBe('UNSUPPORTED_SITE');
    expect(ctx.execute).not.toHaveBeenCalled();
  });
  it('bounds a non-cooperative adapter and discards its late result', async () => {
    const ctx = await setup();
    const tool = (await ctx.discover())[0];
    if (!tool) throw new Error('Missing tool');
    ctx.execute.mockClear();
    vi.useFakeTimers();
    ctx.execute.mockImplementationOnce(() => new Promise(() => {}));
    const pending = ctx.provider.execute(
      ctx.tab,
      tool,
      {},
      new AbortController().signal,
    );
    const failure = expect(pending).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
    });
    await vi.waitFor(() => expect(ctx.execute).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(7500);
    await failure;
  });
});

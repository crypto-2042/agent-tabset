import type { TraceEvent } from '../../packages/protocol/src/index.js';
import { describe, expect, it, vi } from 'vitest';
import {
  parse,
  RpcRequestSchema,
  TaskResultSchema,
  ToolListResultSchema,
  RuntimeFailure,
  ConnectionIdSchema,
  GatewayIdSchema,
  scopedConnectionId,
} from '../../packages/protocol/src/index.js';
import type {
  ClientIdentity,
  McpMethod,
  RpcResponse,
  SessionStore,
  TaskDto,
  ToolDescriptor,
  RuntimeTab,
} from '../../packages/protocol/src/index.js';
import { TaskRuntime } from '../../apps/extension/runtime/tasks.js';
import type {
  BrowserTab,
  BrowserWorkspace,
  RuntimeRepository,
} from '../../apps/extension/runtime/ports.js';
import type { WebMcpProvider } from '../../apps/extension/runtime/webmcp.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

class Store implements RuntimeRepository {
  tasks: TaskDto[] = [];
  session: SessionStore = { version: 1, tabs: [], tools: [] };
  loadTasks() {
    return Promise.resolve(structuredClone(this.tasks));
  }
  saveTasks(tasks: TaskDto[]) {
    this.tasks = structuredClone(tasks);
    return Promise.resolve();
  }
  loadSession() {
    return Promise.resolve(structuredClone(this.session));
  }
  saveSession(session: SessionStore) {
    this.session = structuredClone(session);
    return Promise.resolve();
  }
}

class Browser implements BrowserWorkspace {
  focused: number | undefined;
  live: BrowserTab[] = [];
  next = 1;
  granted = true;
  list() {
    return Promise.resolve(structuredClone(this.live));
  }
  open(url: string, title: string, groupId?: number) {
    const tab = {
      tabId: this.next++,
      groupId: groupId ?? this.next + 100,
      windowId: 1,
      url,
      title,
    };
    this.live.push(tab);
    return Promise.resolve(tab);
  }
  close(tabId: number, expectedGroupId?: number) {
    if (
      expectedGroupId !== undefined &&
      this.live.find((tab) => tab.tabId === tabId)?.groupId !== expectedGroupId
    )
      return Promise.reject(new Error('Foreign group'));
    this.live = this.live.filter((tab) => tab.tabId !== tabId);
    return Promise.resolve();
  }
  focus(
    tabId: number,
    expectedGroupId: number,
    reason: Parameters<BrowserWorkspace['focus']>[2],
  ) {
    if (
      !this.live.some(
        (tab) => tab.tabId === tabId && tab.groupId === expectedGroupId,
      )
    )
      return Promise.reject(new Error('Foreign group'));
    if (reason !== 'READ') this.focused = tabId;
    return Promise.resolve(this.focused === tabId);
  }
  hasPermission() {
    return Promise.resolve(this.granted);
  }
  watchOpenedTab() {
    return { next: (): number | undefined => undefined, stop: () => {} };
  }
  groupOpenedTab(
    source: RuntimeTab,
    tabId: number,
  ): Promise<BrowserTab | undefined> {
    void source;
    void tabId;
    return Promise.resolve(undefined);
  }
  grantedOrigins() {
    return Promise.resolve([]);
  }
}

function setup() {
  const store = new Store();
  const browser = new Browser();
  let calls = 0;
  const webmcp: WebMcpProvider = {
    discover: () => Promise.resolve([]),
    execute: () => {
      calls++;
      return Promise.resolve({ status: 'completed', value: 42 });
    },
  };
  const events: TraceEvent[] = [];
  let failTrace: TraceEvent['type'] | undefined;
  const runtime = new TaskRuntime(store, browser, webmcp, {
    append: (event) => {
      if (event.type === failTrace)
        return Promise.reject(new Error('Trace write failed'));
      events.push(event);
      return Promise.resolve();
    },
    list: () => Promise.resolve(events),
  });
  const client: ClientIdentity = { type: 'unknown', name: 'Test agent' };
  const call = (
    method: McpMethod,
    params: unknown,
    connectionId = owner,
    deadlineAt?: number,
  ) =>
    runtime.handle(
      parse(RpcRequestSchema, {
        protocolVersion: 2,
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
        id: crypto.randomUUID(),
        connectionId,
        method,
        params,
      }),
      client,
      new AbortController().signal,
    );
  return {
    store,
    browser,
    runtime,
    call,
    webmcp,
    events,
    getCalls: () => calls,
    failTrace: (type: TraceEvent['type'] | undefined) => {
      failTrace = type;
    },
  };
}

function result(response: RpcResponse): unknown {
  expect(response.status).toBe('success');
  if (response.status !== 'success') throw new Error(response.error.code);
  return response.result;
}

async function create(env: ReturnType<typeof setup>, title = 'Research') {
  return parse(
    TaskResultSchema,
    result(await env.call('browser_task_create', { title })),
  ).task;
}

describe('extension Task runtime', () => {
  it('projects the optional description and plan into the Task', async () => {
    const env = setup();
    const task = parse(
      TaskResultSchema,
      result(
        await env.call('browser_task_create', {
          title: 'Research',
          description: 'Read the fixture value.',
          plan: ['Open the fixture', 'Read read_value'],
        }),
      ),
    ).task;
    expect(task.description).toBe('Read the fixture value.');
    expect(task.plan).toEqual(['Open the fixture', 'Read read_value']);
  });

  it('serializes next-step edits without writing activity or refreshing the task timestamp', async () => {
    const env = setup();
    const task = await create(env);
    const set = (nextStep: string | null, connectionId = owner) =>
      env.call(
        'browser_task_set_next_step',
        { taskId: task.id, nextStep },
        connectionId,
      );
    const save = vi.spyOn(env.store, 'saveTasks');

    expect(await set('Open page', other)).toMatchObject({
      status: 'error',
      error: { code: 'TASK_NOT_OWNED' },
    });
    const [first, second] = await Promise.all([
      set('  Open page  '),
      set('Read tools'),
    ]);
    expect(result(first)).toEqual({ task: { ...task, nextStep: 'Open page' } });
    expect(result(second)).toEqual({
      task: { ...task, nextStep: 'Read tools' },
    });
    expect(result(await set('Read tools'))).toEqual(result(second));
    expect(save).toHaveBeenCalledTimes(2);
    expect(result(await set(null))).toEqual({ task });
    expect(env.events.map((event) => event.type)).toEqual(['TASK_CREATED']);

    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/',
    });
    expect(await set('Read tools')).toMatchObject({ status: 'success' });
    const paused = parse(
      TaskResultSchema,
      result(await env.call('browser_task_pause', { taskId: task.id })),
    ).task;
    expect(paused).not.toHaveProperty('nextStep');
    expect(await set('Read again')).toMatchObject({
      status: 'error',
      error: { code: 'TASK_PAUSED' },
    });
    const resumed = parse(
      TaskResultSchema,
      result(await env.call('browser_task_resume', { taskId: task.id })),
    ).task;
    expect(resumed).not.toHaveProperty('nextStep');
    expect(await set('Review results')).toMatchObject({ status: 'success' });
    const done = parse(
      TaskResultSchema,
      result(await env.call('browser_task_complete', { taskId: task.id })),
    ).task;
    expect(done).not.toHaveProperty('nextStep');
    expect(await set('Read again')).toMatchObject({
      status: 'error',
      error: { code: 'TASK_COMPLETED' },
    });
  });

  it('projects accepted open and discovery requests until they finish or become invalid', async () => {
    const env = setup();
    const task = await create(env);
    const open = env.browser.open.bind(env.browser);
    let finishOpening = () => {};
    const opening = new Promise<void>((resolve) => {
      finishOpening = resolve;
    });
    vi.spyOn(env.browser, 'open').mockImplementation(async (...args) => {
      await opening;
      return open(...args);
    });
    const opened = env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/private?secret=hidden',
    });
    await vi.waitFor(() =>
      expect(env.runtime.browserProgress()).toEqual([
        {
          taskId: task.id,
          operation: 'opening',
          origin: 'https://example.test',
        },
      ]),
    );
    finishOpening();
    expect(await opened).toMatchObject({ status: 'success' });
    expect(env.runtime.browserProgress()).toEqual([]);

    let finishDiscovery = () => {};
    const discovery = new Promise<ToolDescriptor[]>((resolve) => {
      finishDiscovery = () => resolve([]);
    });
    vi.spyOn(env.webmcp, 'discover').mockReturnValue(discovery);
    const discovered = env.call('browser_webmcp_discover', {
      taskId: task.id,
      tabId: 1,
    });
    await vi.waitFor(() =>
      expect(env.runtime.browserProgress()).toEqual([
        {
          taskId: task.id,
          operation: 'discovering',
          origin: 'https://example.test',
        },
      ]),
    );
    await env.runtime.invalidate(1);
    expect(env.runtime.browserProgress()).toEqual([]);
    finishDiscovery();
    expect(await discovered).toMatchObject({
      status: 'error',
      error: { code: 'REQUEST_CANCELLED' },
    });
  });

  it('creates stable Tasks, lazily groups owned tabs, and isolates Tasks', async () => {
    const env = setup();
    const one = await create(env);
    const two = await create(env, 'Second');
    expect(env.browser.live).toHaveLength(0);
    await env.call('browser_tab_open', {
      taskId: one.id,
      url: 'https://example.test/',
    });
    await env.call('browser_tab_open', {
      taskId: one.id,
      url: 'https://example.test/2',
    });
    await env.call('browser_tab_open', {
      taskId: two.id,
      url: 'https://example.test/',
    });
    expect(env.store.session.tabs[0]?.groupId).toBe(
      env.store.session.tabs[1]?.groupId,
    );
    expect(env.store.session.tabs[0]?.groupId).not.toBe(
      env.store.session.tabs[2]?.groupId,
    );
    expect(
      env.store.tasks.every((task) => task.state.status === 'RUNNING'),
    ).toBe(true);
    expect(
      await env.call('browser_task_get', { taskId: one.id }, other),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_NOT_OWNED' } });
    expect(result(await env.call('browser_task_list', {}, other))).toEqual({
      tasks: [],
    });
    expect(
      await env.call('browser_webmcp_discover', { taskId: two.id, tabId: 1 }),
    ).toMatchObject({ status: 'error', error: { code: 'TAB_NOT_OWNED' } });
  });

  it('pauses a closed workspace and never reopens it implicitly', async () => {
    const env = setup();
    const task = await create(env);
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/',
    });
    await env.browser.close(1);
    await env.runtime.reconcile();
    expect(env.store.tasks[0]?.state).toEqual({
      status: 'PAUSED',
      reason: 'USER_CLOSED_WORKSPACE',
    });
    expect(
      await env.call('browser_tab_open', {
        taskId: task.id,
        url: 'https://example.test/',
      }),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_PAUSED' } });
    expect(
      await env.call('browser_webmcp_call', {
        taskId: task.id,
        tabId: 1,
        toolId: 'native:read',
        arguments: {},
      }),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_PAUSED' } });
    expect(env.browser.live).toHaveLength(0);
    await env.runtime.restorePages(task.id, ['https://example.test/']);
    await env.runtime.restorePages(task.id, ['https://example.test/']);
    expect(env.browser.live).toHaveLength(1);
    expect(env.store.tasks[0]?.state.status).toBe('PAUSED');
    await env.runtime.controlTask(task.id, 'resume');
    await expect(
      env.runtime.restorePages(task.id, ['https://example.test/']),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('rejects detached tabs while allowing remaining Task tabs', async () => {
    const env = setup();
    const task = await create(env);
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/',
    });
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/2',
    });
    const first = env.browser.live[0];
    if (first) first.groupId = -1;
    await env.runtime.reconcile();
    expect(
      await env.call('browser_webmcp_discover', { taskId: task.id, tabId: 1 }),
    ).toMatchObject({ status: 'error', error: { code: 'TAB_NOT_OWNED' } });
    expect(env.store.tasks[0]?.state.status).toBe('RUNNING');
  });

  it('enforces host permission, runs discovered tools directly with bounded audit metadata, and invalidates on navigation', async () => {
    const env = setup();
    const task = await create(env);
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/path?secret=value#fragment',
    });
    env.browser.granted = false;
    expect(
      await env.call('browser_webmcp_discover', { taskId: task.id, tabId: 1 }),
    ).toMatchObject({
      status: 'error',
      error: {
        code: 'HOST_PERMISSION_REQUIRED',
        nextAction: 'GRANT_SITE_ACCESS',
        context: {
          taskId: task.id,
          tabId: 1,
          origin: 'https://example.test',
        },
      },
    });
    const foreign = await env.call(
      'browser_webmcp_discover',
      { taskId: task.id, tabId: 1 },
      other,
    );
    expect(foreign).toMatchObject({
      status: 'error',
      error: { code: 'TASK_NOT_OWNED' },
    });
    if (foreign.status === 'error')
      expect(foreign.error.context).toBeUndefined();

    env.browser.granted = true;
    const tool: ToolDescriptor | undefined = parse(ToolListResultSchema, {
      tools: [
        {
          id: 'native:write',
          taskId: task.id,
          tabId: 1,
          name: 'write',
          origin: 'https://example.test',
          inputSchema: {},
          source: 'native',
          annotations: { readOnlyHint: false, consequentialHint: true },
          discoveredAt: 1,
        },
      ],
    }).tools[0];
    if (!tool) throw new Error('Missing fixture tool');
    env.store.session.tools = [tool];
    expect(
      result(
        await env.call('browser_webmcp_call', {
          taskId: task.id,
          tabId: 1,
          toolId: tool.id,
          arguments: { secret: 'do-not-trace' },
        }),
      ),
    ).toEqual({ status: 'completed', value: 42 });
    expect(env.getCalls()).toBe(1);
    const completed = env.events.find(
      (event) => event.type === 'TOOL_CALL_COMPLETED',
    );
    expect(completed).toMatchObject({
      connectionId: owner,
      risk: 'CONSEQUENTIAL',
      taskId: task.id,
      toolId: tool.id,
    });
    expect(completed?.durationMs).toBeGreaterThanOrEqual(0);
    expect(
      env.events.every(
        (event) =>
          !('arguments' in event) &&
          !('preview' in event) &&
          !('value' in event),
      ),
    ).toBe(true);
    await env.runtime.invalidate(1);
    expect(env.store.session.tools).toEqual([]);
  });

  it('revalidates live mappings and clears tool handles on restart', async () => {
    const env = setup();
    const task = await create(env);
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/',
    });
    await env.runtime.initialize();
    expect(env.store.tasks[0]?.state.status).toBe('RUNNING');
    env.store.session = { version: 1, tabs: [], tools: [] };
    await env.runtime.initialize();
    expect(env.store.tasks[0]?.state.status).toBe('PAUSED');
    expect(env.browser.live).toHaveLength(1);
  });
});

describe('Task control runtime', () => {
  async function running() {
    const env = setup();
    const task = await create(env);
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/',
    });
    return { ...env, task };
  }

  it('keeps discovered metadata after completion but rejects tool calls', async () => {
    const env = await running();
    const tool: ToolDescriptor | undefined = parse(ToolListResultSchema, {
      tools: [
        {
          id: 'native:read',
          taskId: env.task.id,
          tabId: 1,
          name: 'read',
          origin: 'https://example.test',
          inputSchema: {},
          source: 'native',
          annotations: { readOnlyHint: true },
          discoveredAt: 1,
        },
      ],
    }).tools[0];
    if (!tool) throw new Error('Missing fixture tool');
    env.store.session.tools = [tool];
    result(await env.call('browser_task_complete', { taskId: env.task.id }));
    expect(env.store.session.tools).toHaveLength(1);
    expect(
      await env.call('browser_webmcp_call', {
        taskId: env.task.id,
        tabId: 1,
        toolId: tool.id,
        arguments: {},
      }),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_COMPLETED' } });
    result(await env.call('browser_task_resume', { taskId: env.task.id }));
    expect(env.store.session.tools).toEqual([]);
    expect(
      await env.call('browser_webmcp_call', {
        taskId: env.task.id,
        tabId: 1,
        toolId: tool.id,
        arguments: {},
      }),
    ).toMatchObject({ error: { code: 'WEBMCP_TOOL_NOT_FOUND' } });
  });

  it('deletes a task, its owned tabs and its session rows', async () => {
    const env = await running();
    const tab = env.store.session.tabs[0];
    if (!tab) throw new Error('Missing tab');
    env.store.session.tools = [
      parse(ToolListResultSchema, {
        tools: [
          {
            id: 'native:read',
            taskId: env.task.id,
            tabId: tab.tabId,
            name: 'read',
            origin: 'https://example.test',
            inputSchema: {},
            source: 'native',
            annotations: { readOnlyHint: true },
            discoveredAt: 1,
          },
        ],
      }).tools[0]!,
    ];
    await env.runtime.deleteTask(env.task.id);
    expect(env.store.tasks).toEqual([]);
    expect(env.store.session.tabs).toEqual([]);
    expect(env.store.session.tools).toEqual([]);
    expect(env.browser.live).toEqual([]);
  });

  it('pauses/resumes an owned live workspace, supports focus/close, and completes without closing tabs', async () => {
    const env = await running();
    const params = { taskId: env.task.id };
    expect(result(await env.call('browser_task_pause', params))).toMatchObject({
      task: { state: { status: 'PAUSED', reason: 'USER_REQUESTED' } },
    });
    expect(
      await env.call('browser_tab_open', {
        ...params,
        url: 'https://example.test/',
      }),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_PAUSED' } });
    expect(
      await env.call('browser_tab_focus', { taskId: env.task.id, tabId: 1 }),
    ).toMatchObject({ status: 'success' });
    expect(env.browser.focused).toBe(1);
    expect(
      await env.call(
        'browser_tab_close',
        { taskId: env.task.id, tabId: 1 },
        other,
      ),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_NOT_OWNED' } });
    expect(result(await env.call('browser_task_resume', params))).toMatchObject(
      { task: { state: { status: 'RUNNING' } } },
    );
    expect(
      result(await env.call('browser_task_complete', params)),
    ).toMatchObject({ task: { state: { status: 'COMPLETED' } } });
    expect(
      await env.call('browser_tab_open', {
        ...params,
        url: 'https://example.test/',
      }),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_COMPLETED' } });
    expect(env.browser.live).toHaveLength(1);
    await env.runtime.initialize();
    expect(result(await env.call('browser_task_get', params))).toMatchObject({
      task: { state: { status: 'COMPLETED' } },
    });
  });

  it('continues a completed task in place only for its original owner', async () => {
    const env = await running();
    const taskId = env.task.id;
    const original = structuredClone(env.store.session.tabs);
    result(
      await env.call('browser_task_complete', {
        taskId,
        summary: '  Order confirmed  ',
      }),
    );
    await env.runtime.initialize();
    expect(
      result(await env.call('browser_task_get', { taskId })),
    ).toMatchObject({ task: { summary: 'Order confirmed' } });
    expect(
      await env.call('browser_task_resume', { taskId }, other),
    ).toMatchObject({ error: { code: 'TASK_NOT_OWNED' } });
    const nextStep = 'Check the new result';
    expect(
      result(await env.call('browser_task_resume', { taskId, nextStep })),
    ).toMatchObject({
      task: { id: taskId, nextStep, state: { status: 'RUNNING' } },
    });
    expect(env.store.tasks[0]).not.toHaveProperty('summary');
    expect(env.store.session.tabs).toEqual(original);
    expect(env.store.tasks).toHaveLength(1);
    expect(env.events.filter((e) => e.type === 'TASK_CREATED')).toHaveLength(1);
    expect(env.browser.live).toHaveLength(1);
  });

  it.each(['closed', 'detached'])(
    'never recreates a %s completed workspace',
    async (mode) => {
      const env = await running();
      const taskId = env.task.id;
      result(await env.call('browser_task_complete', { taskId }));
      if (mode === 'closed') env.browser.live = [];
      else for (const tab of env.browser.live) tab.groupId = -1;
      expect(await env.call('browser_task_resume', { taskId })).toMatchObject({
        error: { code: 'INVALID_TASK_TRANSITION' },
      });
      expect(env.store.tasks[0]?.state.status).toBe('COMPLETED');
    },
  );

  it('does not recreate or resume an empty paused workspace', async () => {
    const env = await running();
    env.browser.live = [];
    expect(
      await env.call('browser_task_resume', { taskId: env.task.id }),
    ).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_TASK_TRANSITION' },
    });
    expect(env.store.tasks[0]?.state.status).toBe('PAUSED');
    expect(env.browser.live).toHaveLength(0);
  });

  it.each([
    'browser_task_pause',
    'browser_task_resume',
    'browser_task_complete',
  ] as const)('requires the owning connection for %s', async (method) => {
    const env = await running();
    expect(
      await env.call(method, { taskId: env.task.id }, other),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_NOT_OWNED' } });
    expect(env.store.tasks[0]?.state.status).toBe('RUNNING');
  });

  it.each(['panel', 'mcp'])(
    'cancels in-flight waiting and queued operations on %s pause',
    async (source) => {
      const env = await running();
      let entered = false;
      env.webmcp.discover = (_task, _tab, signal) =>
        new Promise((_resolve, reject) => {
          entered = true;
          signal.addEventListener(
            'abort',
            () => reject(new RuntimeFailure('REQUEST_CANCELLED')),
            { once: true },
          );
        });
      const active = env.call('browser_webmcp_discover', {
        taskId: env.task.id,
        tabId: 1,
      });
      await vi.waitFor(() => expect(entered).toBe(true));
      const queued = env.call('browser_tab_open', {
        taskId: env.task.id,
        url: 'https://example.test/queued',
      });
      const pause =
        source === 'panel'
          ? env.runtime.controlTask(env.task.id, 'pause')
          : env.call('browser_task_pause', { taskId: env.task.id });
      expect(await active).toMatchObject({
        status: 'error',
        error: { code: 'REQUEST_CANCELLED' },
      });
      expect(await queued).toMatchObject({
        status: 'error',
        error: { code: 'REQUEST_CANCELLED' },
      });
      await pause;
      expect(env.store.tasks[0]?.state.status).toBe('PAUSED');
      expect(env.browser.live).toHaveLength(1);
    },
  );

  it('does not let a foreign connection cancel active work by requesting a stop', async () => {
    const env = await running();
    let signal: AbortSignal | undefined;
    let release: (() => void) | undefined;
    env.webmcp.discover = (_task, _tab, supplied) =>
      new Promise((resolve) => {
        signal = supplied;
        release = () => resolve([]);
      });
    const active = env.call('browser_webmcp_discover', {
      taskId: env.task.id,
      tabId: 1,
    });
    await vi.waitFor(() => expect(signal).toBeDefined());
    const stop = env.call('browser_task_pause', { taskId: env.task.id }, other);
    expect(signal?.aborted).toBe(false);
    release?.();
    expect(await active).toMatchObject({ status: 'success' });
    expect(await stop).toMatchObject({
      status: 'error',
      error: { code: 'TASK_NOT_OWNED' },
    });
  });

  it('permits trusted user control without transferring connection ownership', async () => {
    const env = await running();
    await env.runtime.controlTask(env.task.id, 'pause');
    await env.runtime.controlTask(env.task.id, 'complete');
    expect(env.store.tasks[0]?.owner.connectionId).toBe(owner);
    expect(
      await env.call('browser_task_get', { taskId: env.task.id }, other),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_NOT_OWNED' } });
  });

  it('invalidates only the changed Task cache and never resumes across a failed cache write', async () => {
    const env = await running();
    const otherTask = await create(env);
    await env.call('browser_tab_open', {
      taskId: otherTask.id,
      url: 'https://example.test/other',
    });
    env.store.session.tools = parse(ToolListResultSchema, {
      tools: [
        {
          id: 'native:first',
          taskId: env.task.id,
          tabId: 1,
          name: 'read',
          origin: 'https://example.test',
          source: 'native',
          inputSchema: {},
          discoveredAt: 1,
        },
        {
          id: 'native:second',
          taskId: otherTask.id,
          tabId: 2,
          name: 'read',
          origin: 'https://example.test',
          source: 'native',
          inputSchema: {},
          discoveredAt: 1,
        },
      ],
    }).tools;
    await env.runtime.controlTask(env.task.id, 'pause');
    expect(env.store.session.tools.map((tool) => tool.id)).toEqual([
      'native:second',
    ]);
    expect(
      env.store.tasks.find((task) => task.id === otherTask.id)?.state.status,
    ).toBe('RUNNING');
    vi.spyOn(env.store, 'saveSession').mockRejectedValueOnce(
      new Error('Storage unavailable'),
    );
    expect(
      await env.call('browser_task_resume', { taskId: env.task.id }),
    ).toMatchObject({ status: 'error' });
    expect(
      env.store.tasks.find((task) => task.id === env.task.id)?.state.status,
    ).toBe('PAUSED');
  });
});

describe('Gateway lifecycle isolation', () => {
  it('pauses legacy UUIDv4 owners without rewriting ownership or closing tabs', async () => {
    const env = setup();
    const task = await create(env);
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/',
    });
    await env.runtime.retireLegacyConnections();
    expect(env.store.tasks[0]?.owner.connectionId).toBe(owner);
    expect(env.store.tasks[0]?.state).toEqual({
      status: 'PAUSED',
      reason: 'GATEWAY_DISCONNECTED',
    });
    expect(env.browser.live).toHaveLength(1);
  });

  it('records a Hub handoff without transferring ownership', async () => {
    const env = setup();
    const a = await create(env);
    result(
      await env.call('browser_tab_open', {
        taskId: a.id,
        url: 'https://example.test/',
      }),
    );
    await env.runtime.disconnectOwner(a.owner.connectionId, true);
    expect(env.store.tasks[0]).toMatchObject({
      owner: { connectionId: owner },
      state: { status: 'PAUSED', reason: 'AGENT_SWITCH' },
    });
  });
  it('pauses only the disconnected owner and preserves another owner work', async () => {
    const env = setup();
    const taskA = await create(env);
    const taskB = parse(
      TaskResultSchema,
      result(
        await env.call(
          'browser_task_create',
          { title: 'Other peer task' },
          other,
        ),
      ),
    ).task;
    await env.call('browser_tab_open', {
      taskId: taskA.id,
      url: 'https://example.test/a',
    });
    await env.call(
      'browser_tab_open',
      { taskId: taskB.id, url: 'https://example.test/b' },
      other,
    );
    const tools = parse(ToolListResultSchema, {
      tools: [taskA, taskB].map((task, index) => ({
        id: `native:peer-${index}`,
        taskId: task.id,
        tabId: index + 1,
        documentId: `doc-${index}`,
        name: 'write',
        description: 'Write',
        origin: 'https://example.test',
        source: 'native',
        inputSchema: {},
        annotations: { readOnlyHint: false },
        discoveredAt: 1,
      })),
    }).tools;
    const second = tools[1];
    if (!second) throw new Error('Missing tools');
    env.store.session.tools = tools;
    await env.runtime.disconnectOwner(
      parse(ConnectionIdSchema, taskA.owner.connectionId),
    );
    expect(
      env.store.tasks.find((task) => task.id === taskA.id)?.state.status,
    ).toBe('PAUSED');
    expect(
      env.store.tasks.find((task) => task.id === taskB.id)?.state.status,
    ).toBe('RUNNING');
    expect(env.store.session.tools.map((tool) => tool.id)).toEqual([second.id]);
  });
});

describe('concurrent provider transactions', () => {
  async function pair() {
    const env = setup();
    const a = await create(env);
    const b = parse(
      TaskResultSchema,
      result(
        await env.call('browser_task_create', { title: 'Concurrent B' }, other),
      ),
    ).task;
    await env.call('browser_tab_open', {
      taskId: a.id,
      url: 'https://example.test/a',
    });
    await env.call(
      'browser_tab_open',
      { taskId: b.id, url: 'https://example.test/b' },
      other,
    );
    const tool = (task: TaskDto, tabId: number) =>
      parse(ToolListResultSchema, {
        tools: [
          {
            id: `native:${tabId}`,
            taskId: task.id,
            tabId,
            documentId: `doc-${tabId}`,
            name: 'read',
            origin: 'https://example.test',
            source: 'native',
            annotations: { readOnlyHint: true },
            inputSchema: {},
            discoveredAt: 1,
          },
        ],
      }).tools;
    return { ...env, a, b, tool };
  }

  it('runs different owners’ read-only calls in parallel without selecting tabs', async () => {
    const env = await pair();
    const tools = [...env.tool(env.a, 1), ...env.tool(env.b, 2)];
    const [firstTool, secondTool] = tools;
    if (!firstTool || !secondTool) throw new Error('Missing tools');
    env.store.session.tools = tools;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi
      .spyOn(env.webmcp, 'execute')
      .mockImplementation(async (tab) => {
        expect(env.browser.focused).toBeUndefined();
        if (tab.tabId === 1) await blocked;
        return { status: 'completed', value: true };
      });
    const first = env.call('browser_webmcp_call', {
      taskId: env.a.id,
      tabId: 1,
      toolId: firstTool.id,
      arguments: {},
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const second = env.call(
      'browser_webmcp_call',
      {
        taskId: env.b.id,
        tabId: 2,
        toolId: secondTool.id,
        arguments: {},
      },
      other,
    );
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    expect(await second).toMatchObject({ status: 'success' });
    expect(env.browser.focused).toBeUndefined();
    release();
    expect(await first).toMatchObject({ status: 'success' });
    expect(env.browser.focused).toBeUndefined();
  });

  it('cancels only calls on a revoked host and drops their cached tools across ports', async () => {
    const env = await pair();
    const first = env.tool(env.a, 1)[0];
    const second = env.tool(env.b, 2)[0];
    if (!first || !second || !env.browser.live[1])
      throw new Error('Missing tools');
    env.browser.live[1].url = 'https://sibling.test/b';
    env.store.session.tools = [
      first,
      { ...second, origin: 'https://sibling.test' },
    ];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const signals = new Map<number, AbortSignal>();
    env.webmcp.execute = async (tab, _tool, _args, signal) => {
      signals.set(tab.tabId, signal);
      await gate;
      return { status: 'completed', value: true };
    };
    const calls = env.store.session.tools.map((tool) =>
      env.call(
        'browser_webmcp_call',
        {
          taskId: tool.taskId,
          tabId: tool.tabId,
          toolId: tool.id,
          arguments: {},
        },
        tool.tabId === 1 ? owner : other,
      ),
    );
    await vi.waitFor(() => expect(signals.size).toBe(2));
    const queued = env.call(
      'browser_webmcp_call',
      {
        taskId: env.b.id,
        tabId: 2,
        toolId: second.id,
        arguments: {},
      },
      other,
    );
    // Wait until the second owner's next read has entered the task queue.
    await env.call('browser_task_list', {}, other);
    await env.runtime.permissionsRemoved(['https://example.test:8443/*']);
    expect(signals.get(1)?.aborted).toBe(true);
    expect(signals.get(2)?.aborted).toBe(false);
    release();
    expect(await Promise.all(calls)).toMatchObject([
      { error: { code: 'HOST_PERMISSION_REQUIRED' } },
      { status: 'success' },
    ]);
    expect(await queued).toMatchObject({ status: 'success' });
    expect(env.store.session.tools.map((t) => t.id)).toEqual([second.id]);
    await env.runtime.permissionsRemoved(['https://*/*']);
    expect(env.store.session.tools).toEqual([]);
  });

  it('preserves successful callbacks on log failure and prevents retry advice on ambiguous failure', async () => {
    const env = await pair();
    const tool = env.tool(env.a, 1)[0];
    if (!tool) throw new Error('Missing tool');
    env.store.session.tools = [tool];
    env.failTrace('TOOL_CALL_COMPLETED');
    const invoke = () =>
      env.call('browser_webmcp_call', {
        taskId: env.a.id,
        tabId: 1,
        toolId: tool.id,
        arguments: {},
      });
    expect(result(await invoke())).toMatchObject({
      status: 'completed',
      value: 42,
    });
    expect(env.getCalls()).toBe(1);
    env.webmcp.execute = () => Promise.reject(new Error('lost result'));
    expect(await invoke()).toMatchObject({
      error: { code: 'OUTCOME_UNKNOWN', nextAction: 'DO_NOT_RETRY' },
    });
  });
  it('keeps output mismatch and provider exceptions local to the failed call', async () => {
    const env = await pair();
    const tool = env.tool(env.a, 1)[0];
    if (!tool) throw new Error('Missing tool');
    env.store.session.tools = [{ ...tool, outputSchema: { type: 'string' } }];
    const invoke = () =>
      env.call('browser_webmcp_call', {
        taskId: env.a.id,
        tabId: 1,
        toolId: tool.id,
        arguments: {},
      });
    const mismatch = await invoke();
    expect(mismatch).toMatchObject({
      status: 'error',
      error: { code: 'OUTCOME_UNKNOWN', nextAction: 'DO_NOT_RETRY' },
    });
    expect(env.events.at(-1)).toMatchObject({
      type: 'TOOL_CALL_FAILED',
      code: 'OUTCOME_UNKNOWN',
      failure: {
        stage: 'output',
        reason: 'OUTPUT_SCHEMA_MISMATCH',
        tabActive: false,
      },
    });
    env.browser.focused = 1;
    env.webmcp.execute = (_tab, _tool, _args, _signal, report) => {
      report?.('script');
      return Promise.reject(new Error('private failure details'));
    };
    const failed = await invoke();
    expect(failed.status === 'error' && failed.error).toEqual(
      mismatch.status === 'error' && mismatch.error,
    );
    expect(env.events.at(-1)?.failure).toEqual({
      stage: 'script',
      reason: 'INTERNAL_ERROR',
      tabActive: true,
    });
    expect(JSON.stringify(env.events)).not.toContain('private failure details');
    expect(env.getCalls()).toBe(1);
  });

  it('records provider time without scheduling a grace period for reads', async () => {
    const env = await pair();
    const tool = env.tool(env.a, 1)[0];
    if (!tool) throw new Error('Missing tool');
    env.store.session.tools = [tool];
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      result(
        await env.call('browser_webmcp_call', {
          taskId: env.a.id,
          tabId: 1,
          toolId: tool.id,
          arguments: {},
        }),
      );
      expect(timer.mock.calls.some(([, delay]) => delay === 100)).toBe(false);
      const event = env.events.find(
        (item) => item.type === 'TOOL_CALL_COMPLETED',
      );
      expect(event?.providerMs).toBeGreaterThanOrEqual(0);
      expect(event?.tabWaitMs).toBeGreaterThanOrEqual(0);
    } finally {
      timer.mockRestore();
    }
  });
  it('never follows a candidate that already belongs to another Task', async () => {
    const env = await pair();
    const tool = env.tool(env.a, 1)[0];
    if (!tool) throw new Error('Missing tool');
    env.store.session.tools = [tool];
    vi.spyOn(env.browser, 'watchOpenedTab').mockReturnValue({
      next: () => 2,
      stop: () => {},
    });
    const group = vi.spyOn(env.browser, 'groupOpenedTab');
    const response = await env.call('browser_webmcp_call', {
      taskId: env.a.id,
      tabId: 1,
      toolId: tool.id,
      arguments: {},
    });
    expect(response).toMatchObject({ status: 'success' });
    expect(result(response)).not.toHaveProperty('openedTab');
    expect(group).not.toHaveBeenCalled();
    expect(env.browser.focused).toBeUndefined();
  });
  it('adopts manual group members, preserves site checks and excludes foreign tabs', async () => {
    const env = await pair();
    const [source, foreign] = env.browser.live;
    if (!source || !foreign) throw new Error('Missing tabs');
    const manual = { ...source, tabId: 3, url: 'https://other.test/manual' };
    foreign.groupId = source.groupId;
    env.browser.live.push(
      manual,
      { ...manual, tabId: 4, pinned: true },
      { ...manual, tabId: 5, windowId: 2 },
      { ...manual, tabId: 6, groupId: -1 },
    );
    vi.spyOn(env.browser, 'groupOpenedTab').mockImplementation((_, id) =>
      Promise.resolve(env.browser.live.find((tab) => tab.tabId === id)),
    );
    const list = async () =>
      result(await env.call('browser_tab_list', { taskId: env.a.id }));
    const both = { tabs: [{ tabId: 1 }, { tabId: 3 }] };
    expect(await list()).toMatchObject(both);
    expect(await list()).toMatchObject(both);
    env.browser.granted = false;
    const discover = () =>
      env.call('browser_webmcp_discover', { taskId: env.a.id, tabId: 3 });
    expect(await discover()).toMatchObject({
      error: { code: 'HOST_PERMISSION_REQUIRED' },
    });
    manual.groupId = -1;
    expect(await discover()).toMatchObject({
      error: { code: 'TAB_NOT_OWNED' },
    });
    manual.groupId = source.groupId;
    expect(await list()).toMatchObject(both);
  });
  it('lists a chain of opened tabs in one scan even in reverse tab order', async () => {
    const env = await pair();
    const groupId = env.browser.live.find((tab) => tab.tabId === 1)?.groupId;
    if (groupId === undefined) throw new Error('Missing group');
    const child = {
      tabId: 3,
      openerTabId: 1,
      windowId: 1,
      groupId: -1,
      url: 'https://example.test/child',
    };
    const target = {
      ...child,
      tabId: 4,
      openerTabId: 3,
      url: 'https://example.test/target',
    };
    env.browser.live.push(target, child, {
      ...child,
      tabId: 5,
      openerTabId: 99,
    });
    const group = vi
      .spyOn(env.browser, 'groupOpenedTab')
      .mockImplementation((_, id) =>
        Promise.resolve({ ...child, tabId: id, groupId }),
      );
    expect(
      result(await env.call('browser_tab_list', { taskId: env.a.id })),
    ).toMatchObject({
      tabs: [{ tabId: 1 }, { tabId: 3 }, { tabId: 4 }],
    });
    expect(group).toHaveBeenCalledTimes(2);
  });
  it('adopts a tab opened from an owned page after the call returned', async () => {
    const env = await pair();
    env.browser.live.push({
      tabId: 3,
      groupId: -1,
      windowId: 1,
      url: 'https://example.test/later',
      openerTabId: 1,
    });
    const group = vi
      .spyOn(env.browser, 'groupOpenedTab')
      .mockImplementation((opener, tabId) => {
        const candidate = env.browser.live.find((tab) => tab.tabId === tabId);
        if (!candidate) return Promise.resolve(undefined);
        candidate.groupId = opener.groupId;
        return Promise.resolve({
          tabId,
          groupId: opener.groupId,
          windowId: opener.windowId,
          ...(candidate.url ? { url: candidate.url } : {}),
        });
      });
    const listed = result(
      await env.call('browser_tab_list', { taskId: env.a.id }),
    );
    expect(group).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 1 }),
      3,
    );
    const tabs = (listed as { tabs: { tabId: number; url?: string }[] }).tabs;
    expect(
      tabs.some(
        (tab) => tab.tabId === 3 && tab.url === 'https://example.test/later',
      ),
    ).toBe(true);
    expect(env.store.session.tabs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: env.a.id,
          tabId: 3,
          membership: 'attached',
          groupId: env.browser.live.find((tab) => tab.tabId === 1)?.groupId,
        }),
      ]),
    );
    expect(env.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'TAB_OPENED',
          taskId: env.a.id,
          tabId: 3,
          actor: 'runtime',
        }),
      ]),
    );
    expect(
      await env.call(
        'browser_webmcp_discover',
        { taskId: env.b.id, tabId: 3 },
        other,
      ),
    ).toMatchObject({ status: 'error', error: { code: 'TAB_NOT_OWNED' } });
    env.browser.granted = false;
    expect(
      await env.call('browser_webmcp_discover', { taskId: env.a.id, tabId: 3 }),
    ).toMatchObject({
      status: 'error',
      error: { code: 'HOST_PERMISSION_REQUIRED' },
    });
    expect(group).toHaveBeenCalledTimes(1);
  });
  it('drops a stale URL when the opened tab is now navigating from blank', async () => {
    const env = await pair();
    env.browser.live.push({
      tabId: 3,
      groupId: -1,
      windowId: 1,
      openerTabId: 1,
      url: 'https://example.test/stale',
    });
    vi.spyOn(env.browser, 'groupOpenedTab').mockResolvedValue({
      tabId: 3,
      groupId: 102,
      windowId: 1,
      navigationPending: true,
    });
    const listed = result(
      await env.call('browser_tab_list', { taskId: env.a.id }),
    );
    expect(listed).toMatchObject({ tabs: [expect.anything(), { tabId: 3 }] });
    expect(listed).not.toHaveProperty('tabs.1.url');
  });
  it('reconciles an opener URL commit once and skips unrelated navigation', async () => {
    const env = await pair();
    const list = vi.spyOn(env.browser, 'list');
    await env.runtime.invalidate(3);
    expect(list).not.toHaveBeenCalled();
    const source = env.browser.live.find((tab) => tab.tabId === 1);
    if (!source) throw new Error('Missing opener');
    const target = {
      tabId: 3,
      groupId: source.groupId,
      windowId: 1,
      openerTabId: 1,
      url: 'https://example.test/late',
    };
    env.browser.live.push(target);
    vi.spyOn(env.browser, 'groupOpenedTab').mockResolvedValue(target);
    await env.runtime.invalidate(3, true);
    expect(list).toHaveBeenCalledTimes(1);
    expect(env.store.session.tabs).toContainEqual(
      expect.objectContaining({
        taskId: env.a.id,
        tabId: 3,
        membership: 'attached',
      }),
    );
    await env.runtime.invalidate(3, true);
    expect(list).toHaveBeenCalledTimes(2);
    expect(
      env.events.filter(
        (event) => event.type === 'TAB_OPENED' && event.tabId === 3,
      ),
    ).toHaveLength(1);
  });
  it('waits for a web target before adopting outside a call', async () => {
    const env = await pair();
    env.browser.live.push({
      tabId: 3,
      groupId: -1,
      windowId: 1,
      openerTabId: 1,
    });
    const group = vi
      .spyOn(env.browser, 'groupOpenedTab')
      .mockImplementation((opener, tabId) =>
        Promise.resolve({
          tabId,
          groupId: opener.groupId,
          windowId: opener.windowId,
          url: 'https://example.test/later',
        }),
      );
    const listed = async (tabId: number) =>
      (
        result(await env.call('browser_tab_list', { taskId: env.a.id })) as {
          tabs: { tabId: number }[];
        }
      ).tabs.some((tab) => tab.tabId === tabId);
    expect(await listed(3)).toBe(false);
    expect(group).not.toHaveBeenCalled();
    const pending = env.browser.live.find((tab) => tab.tabId === 3);
    if (!pending) throw new Error('Missing pending tab');
    pending.navigationPending = true;
    expect(await listed(3)).toBe(true);
    expect(group).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 1 }),
      3,
    );
  });
  it('returns openedTab when reconciliation adopted the candidate during the call', async () => {
    const env = await pair();
    const tool = env.tool(env.a, 1)[0];
    if (!tool) throw new Error('Missing tool');
    env.store.session.tools = [tool];
    env.browser.live.push({
      tabId: 3,
      groupId: -1,
      windowId: 1,
      url: 'https://example.test/later',
      openerTabId: 1,
    });
    vi.spyOn(env.browser, 'watchOpenedTab').mockReturnValue({
      next: () => 3,
      stop: () => {},
    });
    vi.spyOn(env.browser, 'groupOpenedTab').mockImplementation(
      (opener, tabId) => {
        const candidate = env.browser.live.find((tab) => tab.tabId === tabId);
        if (!candidate) return Promise.resolve(undefined);
        candidate.groupId = opener.groupId;
        return Promise.resolve({
          tabId,
          groupId: opener.groupId,
          windowId: opener.windowId,
          ...(candidate.url ? { url: candidate.url } : {}),
        });
      },
    );
    const response = await env.call('browser_webmcp_call', {
      taskId: env.a.id,
      tabId: 1,
      toolId: tool.id,
      arguments: {},
    });
    expect(result(response)).toMatchObject({
      status: 'completed',
      openedTab: {
        taskId: env.a.id,
        tabId: 3,
        url: 'https://example.test/later',
      },
    });
    expect(env.browser.focused).toBeUndefined();
  });

  it('lets another Task finish and merges its discovery without losing either cache', async () => {
    const env = await pair();
    let release!: (tools: ToolDescriptor[]) => void;
    let started = false;
    env.webmcp.discover = (taskId) =>
      taskId === env.a.id
        ? new Promise((resolve) => {
            started = true;
            release = resolve;
          })
        : Promise.resolve(env.tool(env.b, 2));
    const first = env.call('browser_webmcp_discover', {
      taskId: env.a.id,
      tabId: 1,
    });
    await vi.waitFor(() => expect(started).toBe(true));
    expect(
      await env.call(
        'browser_webmcp_discover',
        { taskId: env.b.id, tabId: 2 },
        other,
      ),
    ).toMatchObject({ status: 'success' });
    expect(env.store.session.tools.map((tool) => tool.tabId)).toEqual([2]);
    release(env.tool(env.a, 1));
    expect(await first).toMatchObject({ status: 'success' });
    expect(env.store.session.tools.map((tool) => tool.tabId).sort()).toEqual([
      1, 2,
    ]);
  });

  it('commits pause before a non-cooperative provider finishes and rejects its late discovery', async () => {
    const env = await pair();
    let release!: (tools: ToolDescriptor[]) => void;
    let started = false;
    env.webmcp.discover = () =>
      new Promise((resolve) => {
        started = true;
        release = resolve;
      });
    const first = env.call('browser_webmcp_discover', {
      taskId: env.a.id,
      tabId: 1,
    });
    await vi.waitFor(() => expect(started).toBe(true));
    await env.runtime.controlTask(env.a.id, 'pause');
    expect(
      env.store.tasks.find((task) => task.id === env.a.id)?.state.status,
    ).toBe('PAUSED');
    release(env.tool(env.a, 1));
    expect(await first).toMatchObject({
      status: 'error',
      error: { code: 'REQUEST_CANCELLED' },
    });
    expect(env.store.session.tools).toEqual([]);
  });

  it('does not let a foreign owner occupy a busy Task provider queue', async () => {
    const env = await pair();
    let release!: (tools: ToolDescriptor[]) => void;
    let started = false;
    env.webmcp.discover = () =>
      new Promise((resolve) => {
        started = true;
        release = resolve;
      });
    const first = env.call('browser_webmcp_discover', {
      taskId: env.a.id,
      tabId: 1,
    });
    await vi.waitFor(() => expect(started).toBe(true));
    expect(
      await env.call(
        'browser_webmcp_discover',
        { taskId: env.a.id, tabId: 1 },
        other,
      ),
    ).toMatchObject({ status: 'error', error: { code: 'TASK_NOT_OWNED' } });
    release([]);
    await first;
  });

  it('rejects late same-URL navigation results instead of repopulating stale handles', async () => {
    const env = await pair();
    let release!: (tools: ToolDescriptor[]) => void;
    let started = false;
    env.webmcp.discover = () =>
      new Promise((resolve) => {
        started = true;
        release = resolve;
      });
    const first = env.call('browser_webmcp_discover', {
      taskId: env.a.id,
      tabId: 1,
    });
    await vi.waitFor(() => expect(started).toBe(true));
    await env.runtime.invalidate(1);
    release(env.tool(env.a, 1));
    expect(await first).toMatchObject({
      status: 'error',
      error: { code: 'REQUEST_CANCELLED' },
    });
    expect(env.store.session.tools).toEqual([]);
  });

  it('preserves another Task cache when this discovery commit fails', async () => {
    const env = await pair();
    env.store.session.tools = env.tool(env.b, 2);
    env.webmcp.discover = () => Promise.resolve(env.tool(env.a, 1));
    vi.spyOn(env.store, 'saveSession').mockRejectedValueOnce(
      new Error('Write failed'),
    );
    expect(
      await env.call('browser_webmcp_discover', { taskId: env.a.id, tabId: 1 }),
    ).toMatchObject({ status: 'error' });
    expect(env.store.session.tools.map((tool) => tool.tabId)).toEqual([2]);
  });

  it('keeps capacity for a second owner sharing the same Gateway', async () => {
    const env = await pair();
    const gateway = parse(GatewayIdSchema, crypto.randomUUID());
    const first = await scopedConnectionId(
      gateway,
      parse(ConnectionIdSchema, owner),
    );
    const second = await scopedConnectionId(
      gateway,
      parse(ConnectionIdSchema, other),
    );
    const pending = Array.from({ length: 32 }, () =>
      env.call('browser_task_list', {}, first),
    );
    const sibling = env.call('browser_task_list', {}, second);
    await Promise.all(pending);
    expect(await sibling).toMatchObject({
      status: 'success',
      result: { tasks: [] },
    });
  });

  it('queues explicit agent focus behind a foreground provider and rechecks membership', async () => {
    const env = await pair();
    const tool = env.tool(env.a, 1)[0];
    if (!tool) throw new Error('Missing tool');
    env.store.session.tools = [
      { ...tool, annotations: { readOnlyHint: false } },
    ];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi
      .spyOn(env.webmcp, 'execute')
      .mockImplementation(async () => {
        await held;
        return { status: 'completed', value: true };
      });
    const first = env.call('browser_webmcp_call', {
      taskId: env.a.id,
      tabId: 1,
      toolId: tool.id,
      arguments: {},
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const focus = env.call(
      'browser_tab_focus',
      { taskId: env.b.id, tabId: 2 },
      other,
    );
    await env.call('browser_task_list', {}, other);
    const selected = env.browser.focused;
    env.browser.live = env.browser.live.filter((tab) => tab.tabId !== 2);
    release();
    expect(await first).toMatchObject({ status: 'success' });
    expect(selected).toBe(1);
    expect(await focus).toMatchObject({ status: 'error' });
  });

  it('bounds ordinary peer admission while retaining capacity for a stop command', async () => {
    const env = await pair();
    const pending = Array.from({ length: 32 }, () =>
      env.call('browser_task_list', {}),
    );
    const overflow = env.call('browser_task_list', {});
    const stop = env.call('browser_task_pause', { taskId: env.a.id });
    expect(await overflow).toMatchObject({
      status: 'error',
      error: { code: 'RESOURCE_LIMIT' },
    });
    expect(await stop).toMatchObject({ status: 'success' });
    await Promise.all(pending);
  });

  it.each(['navigation_triggered', 'completed'] as const)(
    'preserves native %s semantics after document invalidation',
    async (status) => {
      const env = await pair();
      const tool = env.tool(env.a, 1)[0];
      if (!tool) throw new Error('No tool');
      env.store.session.tools = [tool];
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = false;
      env.webmcp.execute = async () => {
        started = true;
        await blocked;
        return status === 'navigation_triggered'
          ? { status }
          : { status, value: 42 };
      };
      const pending = env.call('browser_webmcp_call', {
        taskId: env.a.id,
        tabId: 1,
        toolId: tool.id,
        arguments: {},
      });
      await vi.waitFor(() => expect(started).toBe(true));
      await env.runtime.invalidate(1);
      env.browser.live[0]!.url = 'https://other.example/';
      release();
      if (status === 'navigation_triggered')
        expect(await pending).toMatchObject({
          status: 'success',
          result: { status },
        });
      else
        expect(await pending).toMatchObject({
          status: 'error',
          error: { code: 'WEBMCP_TOOL_NOT_FOUND' },
        });
      expect(env.store.session.tools).toEqual([]);
    },
  );
});

it('rejects persistent task and tab capacity before creating new browser resources', async () => {
  const env = setup();
  const task = await create(env);
  env.store.tasks = Array.from(
    { length: 1000 },
    () =>
      parse(TaskResultSchema, { task: { ...task, id: crypto.randomUUID() } })
        .task,
  );
  expect(
    await env.call('browser_task_create', { title: 'Over capacity' }),
  ).toMatchObject({
    status: 'error',
    error: { code: 'STORAGE_LIMIT', nextAction: 'USER_REVIEW_CAPACITY' },
  });
  expect(env.store.tasks).toHaveLength(1000);
  env.store.tasks = [{ ...task, state: { status: 'RUNNING' } }];
  env.store.session.tabs = Array.from({ length: 1000 }, (_, index) => ({
    taskId: task.id,
    tabId: index + 1,
    groupId: 1,
    attachedAt: 1,
    membership: 'attached',
  }));
  env.browser.live = env.store.session.tabs.map((tab) => ({
    tabId: tab.tabId,
    groupId: 1,
    windowId: 1,
    url: 'https://example.test/',
  }));
  const open = vi.spyOn(env.browser, 'open');
  expect(
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/new',
    }),
  ).toMatchObject({ status: 'error', error: { code: 'STORAGE_LIMIT' } });
  expect(open).not.toHaveBeenCalled();
});

it('reviews site grants only for live attached membership and rejects a changed origin', async () => {
  const env = setup();
  const task = await create(env);
  await env.call('browser_tab_open', {
    taskId: task.id,
    url: 'https://example.test/private?token=value',
  });
  env.browser.granted = false;
  expect(
    await env.runtime.reviewSiteAccess(task.id, 1, 'https://example.test'),
  ).toEqual({ taskId: task.id, tabId: 1, origin: 'https://example.test' });
  await expect(
    env.runtime.reviewSiteAccess(task.id, 1, 'https://example.test', true),
  ).rejects.toMatchObject({ code: 'HOST_PERMISSION_REQUIRED' });
  env.browser.granted = true;
  await expect(
    env.runtime.reviewSiteAccess(task.id, 1, 'https://example.test', true),
  ).resolves.toMatchObject({ origin: 'https://example.test' });
  const live = env.browser.live[0];
  if (!live) throw new Error('Missing tab');
  live.url = 'https://different.test/';
  await expect(
    env.runtime.reviewSiteAccess(task.id, 1, 'https://example.test'),
  ).rejects.toMatchObject({ code: 'REVIEW_CHANGED' });
  live.groupId = -1;
  await expect(
    env.runtime.reviewSiteAccess(task.id, 1, 'https://different.test'),
  ).rejects.toMatchObject({ code: 'TAB_NOT_OWNED' });
  expect(env.getCalls()).toBe(0);
});

describe('discovery reasons', () => {
  it('distinguishes pending navigation from an unsupported committed URL', async () => {
    const env = setup();
    const task = await create(env);
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/',
    });
    const tab = env.browser.live[0];
    if (!tab) throw new Error('Expected an owned tab');
    const permission = vi.spyOn(env.browser, 'hasPermission');
    const discover = vi.spyOn(env.webmcp, 'discover');
    const params = { taskId: task.id, tabId: tab.tabId };

    delete tab.url;
    tab.navigationPending = true;
    expect(await env.call('browser_webmcp_discover', params)).toMatchObject({
      status: 'error',
      error: { code: 'WEBMCP_UNAVAILABLE' },
    });
    delete tab.navigationPending;
    expect(await env.call('browser_webmcp_discover', params)).toMatchObject({
      status: 'error',
      error: { code: 'UNSUPPORTED_URL' },
    });
    expect(permission).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();

    tab.url = 'https://redirect.test/';
    env.browser.granted = false;
    expect(await env.call('browser_webmcp_discover', params)).toMatchObject({
      status: 'error',
      error: {
        code: 'HOST_PERMISSION_REQUIRED',
        context: { origin: 'https://redirect.test' },
      },
    });
    expect(permission).toHaveBeenCalledWith('https://redirect.test/');
    expect(discover).not.toHaveBeenCalled();
    expect(
      env.events.filter((event) => event.type === 'TOOL_DISCOVERY_FAILED'),
    ).toEqual([
      expect.objectContaining({
        taskId: task.id,
        tabId: tab.tabId,
        code: 'WEBMCP_UNAVAILABLE',
        navigationPending: true,
      }),
      expect.objectContaining({
        taskId: task.id,
        tabId: tab.tabId,
        code: 'UNSUPPORTED_URL',
      }),
      expect.objectContaining({
        taskId: task.id,
        tabId: tab.tabId,
        code: 'HOST_PERMISSION_REQUIRED',
        origin: 'https://redirect.test',
      }),
    ]);
  });

  it('reports NO_TOOLS by default and the provider explanation when available', async () => {
    const env = setup();
    const task = await create(env);
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/',
    });
    const params = { taskId: task.id, tabId: 1 };
    expect(
      result(await env.call('browser_webmcp_discover', params)),
    ).toMatchObject({ tools: [], reason: 'NO_TOOLS' });
    env.webmcp.explainEmpty = () => Promise.resolve('UNSUPPORTED_SITE');
    expect(
      result(await env.call('browser_webmcp_discover', params)),
    ).toMatchObject({ tools: [], reason: 'UNSUPPORTED_SITE' });
  });
});

describe('deleteTask group ownership and tab open trace resilience', () => {
  it('closes attached tabs in the task group and leaves detached or moved tabs open', async () => {
    const env = setup();
    const task = await create(env, 'Cleanup');
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/one',
    });
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/two',
    });
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/three',
    });
    // User ungroups tab 2 and drags tab 3 into a different group.
    const tab2 = env.browser.live.find((tab) => tab.tabId === 2);
    const tab3 = env.browser.live.find((tab) => tab.tabId === 3);
    if (!tab2 || !tab3) throw new Error('Expected tabs 2 and 3');
    tab2.groupId = -1;
    tab3.groupId = 999;

    await env.runtime.deleteTask(task.id);

    expect(env.browser.live.map((tab) => tab.tabId)).toEqual([2, 3]);
    expect(env.store.tasks).toEqual([]);
  });

  it('preflights the full history selection and keeps tabs by default', async () => {
    const env = setup();
    const a = await create(env);
    const b = await create(env);
    for (const task of [a, b])
      result(
        await env.call('browser_tab_open', {
          taskId: task.id,
          url: 'https://example.test/',
        }),
      );
    result(await env.call('browser_task_complete', { taskId: a.id }));
    await expect(
      env.runtime.deleteHistory([a.id, b.id], true),
    ).rejects.toMatchObject({ code: 'REVIEW_CHANGED' });
    expect(env.browser.live).toHaveLength(2);
    await env.runtime.deleteHistory([a.id], false);
    expect(env.browser.live).toHaveLength(2);
    expect(env.store.session.tabs.map((tab) => tab.taskId)).toEqual([b.id]);
    result(await env.call('browser_task_complete', { taskId: b.id }));
    await env.runtime.deleteHistory([b.id], true);
    expect(env.browser.live.map((t) => t.tabId)).toEqual([1]);
    expect(await env.store.loadTasks()).toHaveLength(0);
  });
  it('keeps an already-opened tab when trace append fails and skips redundant RUNNING transitions', async () => {
    const env = setup();
    const task = await create(env, 'Trace');
    await env.call('browser_tab_open', {
      taskId: task.id,
      url: 'https://example.test/first',
    });
    const transitionsBefore = env.events.filter(
      (event) => event.type === 'TASK_STATUS_CHANGED',
    ).length;
    env.failTrace('TAB_OPENED');
    const opened = result(
      await env.call('browser_tab_open', {
        taskId: task.id,
        url: 'https://example.test/second',
      }),
    );
    expect(opened).toMatchObject({ tab: { tabId: 2 } });
    expect(env.browser.live.map((tab) => tab.tabId)).toEqual([1, 2]);
    expect(
      env.events.filter((event) => event.type === 'TASK_STATUS_CHANGED').length,
    ).toBe(transitionsBefore);
  });
});

describe('workspace reconciliation at capacity', () => {
  it.each([10, 100, 500, 1000])(
    'preserves stable membership with %i tasks, 50 tabs and 500 tools',
    async (count) => {
      const env = setup();
      const task = await create(env);
      result(
        await env.call('browser_tab_open', {
          taskId: task.id,
          url: 'https://example.test/',
        }),
      );
      const first = env.store.session.tabs[0];
      if (!first) throw new Error('Missing first tab');
      for (let i = 1; i < count; i++)
        env.store.tasks.push(
          parse(TaskResultSchema, {
            task: {
              ...task,
              id: crypto.randomUUID(),
              state: { status: 'COMPLETED' },
            },
          }).task,
        );
      env.browser.live = Array.from({ length: 50 }, (_, i) => ({
        tabId: i + 1,
        groupId: first.groupId,
        windowId: 1,
        url: 'https://example.test/',
      }));
      env.store.session.tabs = env.browser.live.map((t) => ({
        ...first,
        tabId: t.tabId,
      }));
      env.store.session.tools = parse(ToolListResultSchema, {
        tools: Array.from({ length: 500 }, (_, i) => ({
          id: 'native:' + i,
          taskId: task.id,
          tabId: (i % 50) + 1,
          name: 'read_' + i,
          origin: 'https://example.test',
          source: 'native',
          inputSchema: {},
          discoveredAt: 1,
        })),
      }).tools;
      const save = vi.spyOn(env.store, 'saveSession');
      const samples = [];
      for (let i = 0; i < 21; i++) {
        const start = performance.now();
        await env.runtime.reconcile();
        samples.push(performance.now() - start);
      }
      if (process.env['AT_BENCH'])
        console.log({ count, medianMs: samples.sort((a, b) => a - b)[10] });
      expect(save).not.toHaveBeenCalled();
      env.browser.live.shift();
      await env.runtime.reconcile();
      expect(save).toHaveBeenCalledTimes(1);
      expect(env.store.session.tools).toHaveLength(490);
      expect(env.store.tasks).toHaveLength(count);
    },
  );
});

import { describe, expect, it } from 'vitest';
import {
  AdapterViewSchema,
  parse,
  TaskSchema,
  ToolDescriptorSchema,
  TraceEventSchema,
} from '../../packages/protocol/src/index.js';
import type {
  ToolDescriptor,
  TraceEvent,
} from '../../packages/protocol/src/index.js';
import {
  buildTaskTrace,
  formatDuration,
} from '../../apps/extension/entrypoints/sidepanel/task-trace.js';

function makeTask(
  overrides: Partial<{
    status: 'CREATED' | 'RUNNING' | 'PAUSED' | 'COMPLETED';
    createdAt: number;
    updatedAt: number;
  }> = {},
) {
  return parse(TaskSchema, {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Move an order from A to B',
    owner: {
      connectionId: '22222222-2222-4222-8222-222222222222',
      client: { type: 'claude-code', name: 'claude-code' },
    },
    state:
      overrides.status === 'PAUSED'
        ? { status: 'PAUSED', reason: 'USER_REQUESTED' }
        : { status: overrides.status ?? 'COMPLETED' },
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 2500,
  });
}

function makeEvent(fields: Record<string, unknown>): TraceEvent {
  return parse(TraceEventSchema, {
    id: crypto.randomUUID(),
    timestamp: 1000,
    taskId: '11111111-1111-4111-8111-111111111111',
    ...fields,
  });
}

describe('buildTaskTrace', () => {
  it('shows a failed call even when the start event is on an older page', () => {
    const failure = {
      stage: 'output',
      reason: 'OUTPUT_SCHEMA_MISMATCH',
      tabActive: false,
    };
    const trace = buildTaskTrace({
      task: makeTask(),
      events: [
        makeEvent({
          type: 'TOOL_CALL_FAILED',
          toolName: 'read',
          code: 'OUTCOME_UNKNOWN',
          failure,
        }),
      ],
    });
    expect(trace.steps).toMatchObject([
      { kind: 'tool_call', status: 'failed', failure },
    ]);
    expect(trace.tree).toMatchObject([
      { kind: 'tool_call', status: 'failed', failure },
    ]);
  });

  it('folds repeated navigation checks and retains the eventual discovery result', () => {
    const events = [
      makeEvent({ type: 'TAB_OPENED', tabId: 10, timestamp: 1000 }),
      ...[1100, 1400].map((timestamp) =>
        makeEvent({
          type: 'TOOL_DISCOVERY_FAILED',
          tabId: 10,
          timestamp,
          code: 'WEBMCP_UNAVAILABLE',
          navigationPending: true,
        }),
      ),
      makeEvent({
        type: 'TOOLS_DISCOVERED',
        tabId: 10,
        timestamp: 1700,
        toolCount: 0,
        discoveryReason: 'ADAPTER_DISABLED',
      }),
    ];
    const trace = buildTaskTrace({ task: makeTask(), events });
    expect(trace.steps).toMatchObject([
      { kind: 'open_page' },
      {
        kind: 'discovery',
        timestamp: 1700,
        toolCount: 0,
        navigationPending: false,
      },
    ]);
    expect(trace.tree[0]).toMatchObject({
      kind: 'page',
      children: [
        {
          kind: 'tools_discovered',
          navigationPending: true,
          attempts: 2,
          timestamp: 1400,
        },
        { kind: 'tools_discovered', reason: 'ADAPTER_DISABLED', toolCount: 0 },
      ],
    });
  });

  it('merges started and completed tool calls into one node, ignores uncalled tools, and groups page branches', () => {
    const task = makeTask({ createdAt: 1000, updatedAt: 2500 });
    const call1 = crypto.randomUUID();
    const call2 = crypto.randomUUID();
    const events: TraceEvent[] = [
      makeEvent({ timestamp: 1000, type: 'TASK_CREATED' }),
      makeEvent({
        timestamp: 1100,
        type: 'TAB_OPENED',
        tabId: 10,
        origin: 'https://source.example',
      }),
      makeEvent({
        timestamp: 1150,
        type: 'TASK_STATUS_CHANGED',
        status: 'RUNNING',
      }),
      makeEvent({
        timestamp: 1200,
        type: 'TOOLS_DISCOVERED',
        tabId: 10,
        origin: 'https://source.example',
        toolCount: 4,
      }),
      makeEvent({
        timestamp: 1250,
        type: 'TOOL_CALL_STARTED',
        tabId: 10,
        toolId: 'native:read',
        callId: call1,
        toolName: 'read_order',
        origin: 'https://source.example',
        risk: 'READ',
      }),
      makeEvent({
        timestamp: 1300,
        type: 'TOOL_CALL_COMPLETED',
        tabId: 10,
        toolId: 'native:read',
        callId: call1,
        toolName: 'read_order',
        origin: 'https://source.example',
        risk: 'READ',
        durationMs: 42,
      }),
      makeEvent({
        timestamp: 1400,
        type: 'TAB_OPENED',
        tabId: 20,
        origin: 'https://target.example',
      }),
      makeEvent({
        timestamp: 1500,
        type: 'TOOL_CALL_STARTED',
        tabId: 20,
        toolId: 'native:fill',
        callId: call2,
        toolName: 'fill_order',
        origin: 'https://target.example',
        risk: 'WRITE',
        argEntries: [
          { key: 'orderId', value: 'ORD-1001' },
          { key: 'qty', value: '2' },
        ],
      }),
      makeEvent({
        timestamp: 1580,
        type: 'TOOL_CALL_COMPLETED',
        tabId: 20,
        toolId: 'native:fill',
        callId: call2,
        toolName: 'fill_order',
        origin: 'https://target.example',
        risk: 'WRITE',
        argEntries: [
          { key: 'orderId', value: 'ORD-1001' },
          { key: 'qty', value: '2' },
        ],
        durationMs: 75,
      }),
      makeEvent({
        timestamp: 2500,
        type: 'TASK_STATUS_CHANGED',
        status: 'COMPLETED',
      }),
    ];
    const discovered: ToolDescriptor[] = [
      parse(ToolDescriptorSchema, {
        id: 'native:read',
        taskId: task.id,
        tabId: 10,
        source: 'native',
        name: 'read_order',
        origin: 'https://source.example',
        inputSchema: {},
        discoveredAt: 1200,
      }),
      parse(ToolDescriptorSchema, {
        id: 'native:unused',
        taskId: task.id,
        tabId: 10,
        source: 'native',
        name: 'unused_tool',
        origin: 'https://source.example',
        inputSchema: {},
        discoveredAt: 1200,
      }),
    ];
    const tabDetails = new Map([
      [
        10,
        {
          tabId: 10,
          groupId: 1,
          windowId: 1,
          title: 'Source page A',
          url: 'https://source.example/a',
        },
      ],
      [
        20,
        {
          tabId: 20,
          groupId: 1,
          windowId: 1,
          title: 'Target page B',
          url: 'https://target.example/b',
        },
      ],
    ]);

    const trace = buildTaskTrace({
      task,
      events,
      tabDetails,
      tools: discovered,
    });

    expect(trace.pagesUsedCount).toBe(2);
    expect(trace.invokedToolCount).toBe(2);
    expect(trace.totalCallCount).toBe(2);
    expect(trace.invokedTools.map((item) => item.name)).toEqual([
      'read_order',
      'fill_order',
    ]);
    expect(trace.totalToolDurationMs).toBe(117);
    expect(trace.taskDurationMs).toBe(1500);

    // Basic steps include discovery and omit the initial RUNNING transition.
    expect(trace.steps.map((step) => step.kind)).toEqual([
      'open_page',
      'discovery',
      'tool_call',
      'open_page',
      'tool_call',
      'task_state',
    ]);
    const secondOpen = trace.steps[3];
    expect(secondOpen).toMatchObject({ kind: 'open_page', pageIndex: 2 });
    const fillStep = trace.steps[4];
    expect(fillStep).toMatchObject({ kind: 'tool_call', timestamp: 1580 });
    expect(fillStep?.kind === 'tool_call' ? fillStep.args : []).toEqual([
      { key: 'orderId', value: 'ORD-1001' },
      { key: 'qty', value: '2' },
    ]);

    // Debug call tree groups tool calls under page branches, with each call merged into 1 node.
    const pageBranches = trace.tree.filter((node) => node.kind === 'page');
    expect(pageBranches).toHaveLength(2);
    expect(pageBranches[0]?.children.map((child) => child.kind)).toEqual([
      'tools_discovered',
      'tool_call',
    ]);
    expect(pageBranches[1]?.children.map((child) => child.kind)).toEqual([
      'tool_call',
    ]);
    const mergedFill = pageBranches[1]?.children[0];
    expect(mergedFill).toMatchObject({
      kind: 'tool_call',
      toolName: 'fill_order',
      status: 'completed',
      durationMs: 75,
    });
  });

  it('pairs legacy start/fail events without callId via FIFO fallback and counts repeated calls', () => {
    const task = makeTask({
      status: 'RUNNING',
      createdAt: 1000,
      updatedAt: 1500,
    });
    const trace = buildTaskTrace({
      task,
      events: [
        makeEvent({
          timestamp: 1100,
          type: 'TOOL_CALL_STARTED',
          tabId: 5,
          toolId: 'adapter:search',
          toolName: 'search_repo',
        }),
        makeEvent({
          timestamp: 1200,
          type: 'TOOL_CALL_FAILED',
          tabId: 5,
          toolId: 'adapter:search',
          durationMs: 100,
          code: 'WEBMCP_EXECUTION_FAILED',
        }),
        makeEvent({
          timestamp: 1300,
          type: 'TOOL_CALL_STARTED',
          tabId: 5,
          toolId: 'adapter:search',
          toolName: 'search_repo',
        }),
      ],
      now: 1600,
    });

    expect(trace.invokedToolCount).toBe(1);
    expect(trace.totalCallCount).toBe(2);
    expect(trace.invokedTools[0]).toMatchObject({
      name: 'search_repo',
      count: 2,
      failedCount: 1,
    });
    const branch = trace.tree[0];
    expect(branch?.kind).toBe('page');
    if (branch?.kind === 'page') {
      expect(branch.children).toHaveLength(2);
      expect(branch.children[0]).toMatchObject({
        kind: 'tool_call',
        status: 'failed',
        errorCode: 'WEBMCP_EXECUTION_FAILED',
        durationMs: 100,
      });
      expect(branch.children[1]).toMatchObject({
        kind: 'tool_call',
        status: 'running',
      });
    }
  });

  it('formats durations across ms, seconds, and minutes cleanly', () => {
    expect(formatDuration(45)).toBe('45 ms');
    expect(formatDuration(1450)).toBe('1.5s');
    expect(formatDuration(12400)).toBe('12s');
    expect(formatDuration(125_000)).toBe('2m 5s');
  });

  it('assigns readable Page tags, backfills pageTitle onto opened steps, and resolves legacy adapter tools without Unknown tool', () => {
    const task = makeTask({
      status: 'COMPLETED',
      createdAt: 1000,
      updatedAt: 2000,
    });
    const revision = crypto.randomUUID();
    const adapter = parse(AdapterViewSchema, {
      manifest: {
        schemaVersion: 1,
        id: 'github-trending',
        name: 'GitHub Trending',
        version: '1.0.0',
        matches: ['https://github.com/*'],
        excludeMatches: [],
        entry: 'index.js',
        tools: [{ name: 'trending_repositories', risk: 'READ' }],
      },
      sourceDigest: 'a'.repeat(64),
      packageDigest: 'b'.repeat(64),
      revision,
      enabled: true,
      installedAt: 900,
      provenance: { kind: 'local-import' },
      integrity: 'verified',
    });
    const trace = buildTaskTrace({
      task,
      adapters: [adapter],
      events: [
        makeEvent({ timestamp: 1050, type: 'TAB_OPENED', tabId: 987654321 }),
        makeEvent({
          timestamp: 1100,
          type: 'TOOL_CALL_COMPLETED',
          tabId: 987654321,
          toolId: `adapter:${revision}:${crypto.randomUUID()}`,
          pageTitle: 'Trending on GitHub',
          durationMs: 30,
        }),
        makeEvent({ timestamp: 1200, type: 'TAB_OPENED', tabId: 987654322 }),
        makeEvent({
          timestamp: 1300,
          type: 'TOOL_CALL_COMPLETED',
          tabId: 987654322,
          toolId: `native:${'c'.repeat(64)}`,
          durationMs: 15,
        }),
      ],
    });

    expect(trace.pagesUsedCount).toBe(2);
    expect(trace.steps[0]).toMatchObject({
      kind: 'open_page',
      pageTag: 'Page 1',
      site: 'github.com',
      title: 'Trending on GitHub',
    });
    expect(trace.steps[1]).toMatchObject({
      kind: 'tool_call',
      pageTag: 'Page 1',
      toolName: 'trending_repositories',
    });
    expect(trace.steps[2]).toMatchObject({
      kind: 'open_page',
      pageTag: 'Page 2',
    });
    expect(trace.steps[3]).toMatchObject({
      kind: 'tool_call',
      pageTag: 'Page 2',
      toolName: 'Page tool',
    });
    expect(JSON.stringify(trace)).not.toContain('Unknown tool');
    expect(JSON.stringify(trace)).not.toContain('Tab 987654321');
    expect(JSON.stringify(trace)).not.toContain('Tab 987654322');
  });
});

import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ConnectionIdSchema,
  ErrorCodeSchema,
  ERROR_MESSAGES,
  HelloResultSchema,
  HistoryRequestSchema,
  JsonObjectSchema,
  JsonValueSchema,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  MAX_LIST_ITEMS,
  OriginSchema,
  ProtocolErrorSchema,
  protocolError,
  RequestIdSchema,
  RpcRequestSchema,
  RpcResponseSchema,
  RuntimeIdSchema,
  safeParse,
  parse,
  TaskIdSchema,
  TaskSchema,
  TaskStateSchema,
  ToolDescriptorSchema,
  ToolIdSchema,
  WebUrlSchema,
  operationSchemas,
  PanelRequestSchema,
  inferClientType,
} from '../../packages/protocol/src/index.js';
import type {
  Params,
  JsonValue,
  ConnectionId,
  RequestId,
  RpcRequest,
  RpcResponse,
  TaskId,
  ToolId,
} from '../../packages/protocol/src/index.js';

const taskId = '11111111-1111-4111-8111-111111111111';
const connectionId = '22222222-2222-4222-8222-222222222222';
const id = '33333333-3333-4333-8333-333333333333';
const envelope = { protocolVersion: 2, id, connectionId };
const nonce = 'a'.repeat(64);
const task = {
  id: taskId,
  title: 'Research',
  owner: { connectionId, client: { type: 'unknown' } },
  state: { status: 'CREATED' },
  createdAt: 1,
  updatedAt: 1,
};
const tab = { taskId, tabId: 7, url: 'https://example.test/' };
const tool = {
  id: 'native:task:7:read_value',
  taskId,
  tabId: 7,
  name: 'read_value',
  origin: 'https://example.test',
  source: 'native',
  inputSchema: { type: 'object' },
  annotations: { readOnlyHint: true },
  discoveredAt: 1,
};
const hello = {
  proof: nonce,
  nonce,
  extensionId: 'a'.repeat(32),
  extensionVersion: '0.1.0',
  capabilities: {
    tasks: true,
    webmcp: false,
    adapters: false,
  },
};
const cases = [
  {
    method: 'bridge.hello',
    params: { proof: nonce, nonce, client: { type: 'unknown' } },
    result: hello,
  },
  {
    method: 'browser_task_create',
    params: { title: 'Research' },
    result: { task },
  },
  {
    method: 'browser_task_set_next_step',
    params: { taskId, nextStep: 'Read the results' },
    result: { task: { ...task, nextStep: 'Read the results' } },
  },
  { method: 'browser_task_get', params: { taskId }, result: { task } },
  { method: 'browser_task_pause', params: { taskId }, result: { task } },
  { method: 'browser_task_resume', params: { taskId }, result: { task } },
  { method: 'browser_task_complete', params: { taskId }, result: { task } },
  { method: 'browser_adapter_list', params: {}, result: { adapters: [] } },
  { method: 'browser_task_list', params: {}, result: { tasks: [task] } },
  {
    method: 'browser_tab_open',
    params: { taskId, url: 'https://example.test/' },
    result: { tab },
  },
  { method: 'browser_tab_list', params: { taskId }, result: { tabs: [tab] } },
  {
    method: 'browser_webmcp_discover',
    params: { taskId, tabId: 7 },
    result: { tools: [tool] },
  },
  {
    method: 'browser_webmcp_call',
    params: { taskId, tabId: 7, toolId: tool.id, arguments: {} },
    result: { status: 'completed', value: { value: 42 } },
  },
];

describe('versioned protocol', () => {
  it.each(cases)(
    'accepts $method request and result',
    ({ method, params, result }) => {
      expect(
        safeParse(RpcRequestSchema, { ...envelope, method, params }).success,
      ).toBe(true);
      expect(
        safeParse(RpcResponseSchema, {
          ...envelope,
          method,
          status: 'success',
          result,
        }).success,
      ).toBe(true);
    },
  );

  it.each(cases)(
    'rejects extra fields in $method params',
    ({ method, params }) => {
      expect(
        safeParse(RpcRequestSchema, {
          ...envelope,
          method,
          params: { ...params, arbitrary: true },
        }).success,
      ).toBe(false);
    },
  );

  it.each(cases)(
    'accepts a safe $method error and rejects ambiguous responses',
    ({ method, result }) => {
      const error = protocolError('INVALID_ARGUMENT');
      expect(
        safeParse(RpcResponseSchema, {
          ...envelope,
          method,
          status: 'error',
          error,
        }).success,
      ).toBe(true);
      expect(
        safeParse(RpcResponseSchema, {
          ...envelope,
          method,
          status: 'success',
          result,
          error,
        }).success,
      ).toBe(false);
      expect(
        safeParse(RpcResponseSchema, {
          ...envelope,
          method,
          status: 'error',
          result,
          error,
        }).success,
      ).toBe(false);
    },
  );

  it.each(['', '   ', 'x'.repeat(501), 42, null])(
    'rejects invalid completion summaries %j',
    (summary) => {
      expect(
        safeParse(RpcRequestSchema, {
          ...envelope,
          method: 'browser_task_complete',
          params: { taskId, summary },
        }).success,
      ).toBe(false);
    },
  );

  it.each(['', '   ', 'x'.repeat(201), 42])(
    'rejects invalid next-step text %j',
    (nextStep) => {
      expect(
        safeParse(RpcRequestSchema, {
          ...envelope,
          method: 'browser_task_set_next_step',
          params: { taskId, nextStep },
        }).success,
      ).toBe(false);
    },
  );

  const valid = {
    ...envelope,
    method: 'browser_tab_open',
    params: { taskId, url: 'https://example.test/' },
  };
  it.each([
    null,
    [],
    {},
    { ...valid, protocolVersion: 1 },
    { ...valid, protocolVersion: '1' },
    { ...valid, method: 'browser_eval' },
    { ...valid, connectionId: 'spoofed' },
    { ...valid, id: 1 },
    { ...valid, params: {} },
    { ...valid, params: { url: 'https://example.test/' } },
    { ...valid, params: { taskId, url: 'file:///etc/passwd' } },
    { ...valid, params: { ...valid.params, connectionId } },
    { ...valid, result: {} },
  ])('rejects malformed request %#', (value) => {
    expect(safeParse(RpcRequestSchema, value).success).toBe(false);
  });

  it('rejects missing results, mismatched result shapes, and unsupported methods', () => {
    const response = {
      ...envelope,
      method: 'browser_task_get',
      status: 'success',
    };
    for (const value of [
      response,
      { ...response, result: { tools: [] } },
      { ...response, method: 'browser_eval', result: {} },
    ]) {
      expect(safeParse(RpcResponseSchema, value).success).toBe(false);
    }
  });

  it('requires validated handshake metadata and excludes future capabilities', () => {
    for (const approvals of [true, false]) {
      expect(
        safeParse(HelloResultSchema, {
          ...hello,
          capabilities: { ...hello.capabilities, approvals },
        }).success,
      ).toBe(true);
    }
    expect(
      safeParse(RpcRequestSchema, {
        ...envelope,
        method: 'bridge.hello',
        params: { nonce: 'short', client: { type: 'unknown' } },
      }).success,
    ).toBe(false);
    for (const value of [
      { ...hello, nonce: 'bad' },
      { ...hello, extensionId: 'z'.repeat(32) },
      { ...hello, capabilities: { ...hello.capabilities, adapters: 'true' } },
      { ...hello, capabilities: { ...hello.capabilities, approvals: 'true' } },
      { ...hello, capabilities: {} },
    ])
      expect(safeParse(HelloResultSchema, value).success).toBe(false);
  });

  it('supports explicit navigation results and JSON null completion', () => {
    const schema = operationSchemas.browser_webmcp_call.result;
    expect(safeParse(schema, { status: 'navigation_triggered' }).success).toBe(
      true,
    );
    expect(
      safeParse(schema, { status: 'completed', value: null }).success,
    ).toBe(true);
    expect(safeParse(schema, { status: 'completed' }).success).toBe(false);
    expect(
      safeParse(schema, { status: 'navigation_triggered', value: null })
        .success,
    ).toBe(false);
  });
});

describe('identifiers and inferred types', () => {
  it('accepts native UUIDs but rejects numeric/runtime IDs and invalid UUIDs', () => {
    for (const schema of [TaskIdSchema, ConnectionIdSchema, RequestIdSchema]) {
      expect(safeParse(schema, crypto.randomUUID()).success).toBe(true);
      for (const value of [
        '',
        7,
        '7',
        'not-a-uuid',
        taskId + '\n',
        '11111111-1111-1111-1111-111111111111',
      ]) {
        expect(safeParse(schema, value).success).toBe(false);
      }
    }
    expect(safeParse(ToolIdSchema, tool.id).success).toBe(true);
    for (const value of [
      '',
      'x'.repeat(257),
      'tool with spaces',
      tool.id + '\n',
      7,
    ]) {
      expect(safeParse(ToolIdSchema, value).success).toBe(false);
    }
  });

  it('keeps brands distinct and request/result types discriminated', () => {
    expectTypeOf(parse(TaskIdSchema, taskId)).toEqualTypeOf<TaskId>();
    expectTypeOf(
      parse(ConnectionIdSchema, connectionId),
    ).toEqualTypeOf<ConnectionId>();
    expectTypeOf(parse(RequestIdSchema, id)).toEqualTypeOf<RequestId>();
    expectTypeOf(parse(ToolIdSchema, tool.id)).toEqualTypeOf<ToolId>();
    expectTypeOf<ConnectionId>().not.toMatchTypeOf<TaskId>();
    expectTypeOf<RequestId>().not.toMatchTypeOf<TaskId>();
    expectTypeOf<ToolId>().not.toMatchTypeOf<TaskId>();
    expectTypeOf<string>().not.toMatchTypeOf<TaskId>();
    expectTypeOf<
      Extract<RpcRequest, { method: 'browser_tab_open' }>['params']
    >().toEqualTypeOf<Params<'browser_tab_open'>>();
    expectTypeOf<
      Extract<
        RpcRequest,
        { method: 'browser_webmcp_call' }
      >['params']['arguments']
    >().toEqualTypeOf<{
      [key: string]: JsonValue;
    }>();
    expectTypeOf<
      Extract<
        RpcResponse,
        { status: 'success'; method: 'browser_task_list' }
      >['result']
    >().toHaveProperty('tasks');
  });
});

describe('boundary DTO validation', () => {
  it.each(['TASK_NOT_FOUND', 'TASK_PAUSED', 'INTERNAL_ERROR'])(
    'accepts catalog error %s',
    (code) => {
      const parsed = parse(ErrorCodeSchema, code);
      expect(parse(ProtocolErrorSchema, protocolError(parsed)).message).toBe(
        ERROR_MESSAGES[parsed],
      );
    },
  );

  it('rejects arbitrary errors, inherited keys, stack traces, and detail payloads', () => {
    for (const code of ['toString', '__proto__', 'UNRECOGNIZED'])
      expect(safeParse(ErrorCodeSchema, code).success).toBe(false);
    for (const value of [
      { code: 'INTERNAL_ERROR', message: 'secret stack trace' },
      { ...protocolError('INTERNAL_ERROR'), stack: 'secret' },
      { ...protocolError('INTERNAL_ERROR'), data: { token: 'secret' } },
    ])
      expect(safeParse(ProtocolErrorSchema, value).success).toBe(false);
  });

  it('validates lifecycle-specific fields without implementing transitions', () => {
    for (const state of [
      { status: 'CREATED' },
      { status: 'RUNNING' },
      { status: 'COMPLETED' },
      { status: 'PAUSED', reason: 'USER_CLOSED_WORKSPACE' },
      { status: 'FAILED', error: protocolError('INTERNAL_ERROR') },
    ])
      expect(safeParse(TaskSchema, { ...task, state }).success).toBe(true);
    for (const state of [
      { status: 'PAUSED' },
      { status: 'FAILED' },
      { status: 'RUNNING', reason: 'USER_CLOSED_WORKSPACE' },
      { status: 'WAITING_APPROVAL' },
      { status: 'ARCHIVED', reason: 'extra' },
    ])
      expect(safeParse(TaskStateSchema, state).success).toBe(false);
  });

  it.each([-1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '7'])(
    'rejects invalid runtime ID %s',
    (value) => {
      expect(safeParse(RuntimeIdSchema, value).success).toBe(false);
    },
  );

  it.each([
    'https://example.test/path',
    'http://127.0.0.1:8080/',
    'HTTPS://example.test',
  ])('accepts HTTP URL %s', (value) => {
    expect(safeParse(WebUrlSchema, value).success).toBe(true);
  });
  it.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///tmp/x',
    'chrome://settings',
    'chrome-extension://abc/x',
    '/relative',
    'not a URL',
  ])('rejects unsupported URL %s', (value) => {
    expect(safeParse(WebUrlSchema, value).success).toBe(false);
  });

  it('requires an origin, not a URL with a path or credentials', () => {
    expect(safeParse(OriginSchema, 'https://example.test').success).toBe(true);
    for (const value of [
      'https://example.test/path',
      'https://user:pass@example.test',
      'not a URL',
    ])
      expect(safeParse(OriginSchema, value).success).toBe(false);
  });

  it('bounds titles and lists and rejects unnormalized native-tool metadata', () => {
    for (const title of ['', '   ', 'x'.repeat(201)])
      expect(
        safeParse(operationSchemas.browser_task_create.params, { title })
          .success,
      ).toBe(false);
    expect(
      safeParse(operationSchemas.browser_task_list.result, {
        tasks: Array.from({ length: MAX_LIST_ITEMS + 1 }, () => task),
      }).success,
    ).toBe(false);
    for (const value of [
      { ...tool, source: 'adapter' },
      { ...tool, execute: () => 1 },
      { ...tool, annotations: { readOnlyHint: 'true' } },
      { ...tool, description: 'x'.repeat(4097) },
    ])
      expect(safeParse(ToolDescriptorSchema, value).success).toBe(false);
    const withoutAnnotations: { annotations?: unknown } = { ...tool };
    delete withoutAnnotations.annotations;
    expect(safeParse(ToolDescriptorSchema, withoutAnnotations).success).toBe(
      true,
    );
  });
});

describe('bounded JSON payloads', () => {
  it('rejects sparse arrays, extra properties, and accessors without invoking them', () => {
    const accessor = Object.defineProperty({}, 'value', {
      enumerable: true,
      get() {
        throw new Error('must not execute');
      },
    });
    const arrayAccessor = Object.defineProperty([1], '0', {
      get() {
        throw new Error('must not execute');
      },
    });
    const withSymbol = Object.assign([1], { [Symbol('hidden')]: true });
    for (const value of [new Array(2), accessor, arrayAccessor, withSymbol]) {
      expect(safeParse(JsonValueSchema, value).success).toBe(false);
    }
  });

  it.each([
    null,
    true,
    42,
    'text',
    [],
    { nested: [false, null, { value: 1 }] },
  ])('accepts JSON %#', (value) => {
    expect(safeParse(JsonValueSchema, value).success).toBe(true);
  });
  it.each([
    undefined,
    NaN,
    Infinity,
    1n,
    () => 1,
    new Date(),
    new Map(),
    { value: undefined },
    [undefined],
  ])('rejects non-JSON %#', (value) => {
    expect(safeParse(JsonValueSchema, value).success).toBe(false);
  });
  it('requires object arguments and schema metadata', () => {
    for (const value of [null, [], 'text', 1])
      expect(safeParse(JsonObjectSchema, value).success).toBe(false);
    expect(safeParse(JsonObjectSchema, { query: 'search' }).success).toBe(true);
  });
  it('rejects cycles and oversized/deep graphs without throwing', () => {
    const cycle: { child?: unknown } = {};
    cycle.child = cycle;
    expect(safeParse(JsonValueSchema, cycle).success).toBe(false);
    let deep: unknown = null;
    for (let i = 0; i <= MAX_JSON_DEPTH; i++) deep = { child: deep };
    expect(safeParse(JsonValueSchema, deep).success).toBe(false);
    expect(
      safeParse(
        JsonValueSchema,
        Array.from({ length: MAX_JSON_NODES }, () => 0),
      ).success,
    ).toBe(false);
  });
});

describe('task control boundaries', () => {
  it.each(['pause', 'resume', 'complete'])(
    'accepts only scoped %s controls',
    (action) => {
      expect(
        safeParse(PanelRequestSchema, {
          method: 'task.control',
          taskId,
          action,
        }).success,
      ).toBe(true);
      for (const params of [
        {},
        { taskId: 1 },
        { taskId, approved: true },
        { taskId, closeTabs: true },
      ])
        expect(
          safeParse(RpcRequestSchema, {
            ...envelope,
            method: `browser_task_${action}`,
            params,
          }).success,
        ).toBe(false);
    },
  );
  it('keeps removed approval, archive, restore and ownership-transfer commands unavailable', () => {
    for (const action of ['approve', 'restore', 'adopt', 'archive', 'fail'])
      expect(
        safeParse(PanelRequestSchema, {
          method: 'task.control',
          taskId,
          action,
        }).success,
      ).toBe(false);
    for (const method of [
      'browser_approval_approve',
      'browser_webmcp_request_approval',
      'browser_webmcp_approval_get',
      'browser_webmcp_operation_get',
      'browser_task_archive',
      'browser_task_overview',
      'browser_webmcp_list',
      'browser_user_attention_request',
      'browser_task_restore',
      'browser_task_adopt',
    ])
      expect(
        safeParse(RpcRequestSchema, { ...envelope, method, params: { taskId } })
          .success,
      ).toBe(false);
    expect(safeParse(TaskStateSchema, { status: 'ARCHIVED' }).success).toBe(
      false,
    );
  });
});

describe('AI agent identity recognition', () => {
  it.each([
    ['Claude Code', 'claude-code'],
    ['Anthropic Desktop', 'claude-code'],
    ['OpenAI Codex CLI', 'codex'],
    ['Cursor', 'cursor'],
    ['DeepSeek Harness', 'dsh'],
    ['Gemini CLI', 'gemini'],
    ['Google Antigravity', 'antigravity'],
    ['Windsurf Editor', 'windsurf'],
    ['GitHub Copilot', 'copilot'],
    ['Visual Studio Code', 'copilot'],
    ['Cline', 'cline'],
    ['Roo Code', 'roo-code'],
    ['Zed', 'zed'],
    ['OpenCode', 'opencode'],
    ['Open Code CLI', 'opencode'],
    ['Tencent CodeBuddy for VSCode', 'codebuddy'],
    ['code-buddy', 'codebuddy'],
    ['ZCode Agent', 'zcode'],
    ['z-code', 'zcode'],
    ['Qoder CLI', 'qoder'],
    ['Qoder for JetBrains', 'qoder'],
    ['Aider', 'aider'],
    ['Amp CLI', 'amp'],
    ['Sourcegraph Amp', 'amp'],
    ['Kiro', 'kiro'],
    ['Trae IDE', 'trae'],
    ['Qwen Code', 'qwen'],
    ['Augment Code', 'augment'],
    ['JetBrains Junie', 'jetbrains'],
    ['Continue Dev', 'continue'],
    ['Goose Agent', 'goose'],
    ['Warp Terminal', 'warp'],
    ['Manus', 'manus'],
    ['OpenClaw', 'openclaw'],
    ['Example MCP Client', 'unknown'],
    ['Customized Agent', 'unknown'],
    [undefined, 'unknown'],
  ] as const)('classifies %s as %s', (name, expected) => {
    expect(inferClientType(name)).toBe(expected);
  });
});

it('bounds and validates history deletion separately from the general panel protocol', () => {
  const id = crypto.randomUUID();
  const request = { method: 'history.delete', taskIds: [id], closeTabs: false };
  expect(parse(HistoryRequestSchema, request)).toEqual(request);
  expect(safeParse(PanelRequestSchema, request).success).toBe(false);
  for (const taskIds of [
    [],
    [id, id],
    ['invalid'],
    Array.from({ length: MAX_LIST_ITEMS + 1 }, () => crypto.randomUUID()),
  ])
    expect(
      safeParse(HistoryRequestSchema, { ...request, taskIds }).success,
    ).toBe(false);
  expect(
    safeParse(HistoryRequestSchema, { ...request, closeTabs: 'false' }).success,
  ).toBe(false);
});

it('accepts only sanitized workspace paths', () => {
  const request = (page: string) =>
    safeParse(PanelRequestSchema, {
      method: 'workspace.restore',
      taskId: crypto.randomUUID(),
      pages: [page],
    }).success;
  expect(request('https://example.test/a')).toBe(true);
  for (const url of [
    'https://example.test/?secret=value',
    'https://example.test/#fragment',
    'https://a:b@example.test/',
    'file:///private',
    'javascript:alert(1)',
  ])
    expect(request(url)).toBe(false);
});

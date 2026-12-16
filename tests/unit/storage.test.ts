import { describe, expect, it } from 'vitest';
import {
  safeParse,
  TaskStoreSchema,
  SessionStoreSchema,
  TraceEventSchema,
  safeError,
  ProtocolErrorSchema,
  protocolError,
} from '../../packages/protocol/src/index.js';

const taskId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const task = {
  id: taskId,
  title: 'Stored task',
  owner: { connectionId: otherId, client: { type: 'unknown' } },
  state: { status: 'RUNNING' },
  createdAt: 1,
  updatedAt: 1,
};
const tab = {
  taskId,
  tabId: 1,
  groupId: 10,
  attachedAt: 1,
  membership: 'attached',
};

describe('persisted boundaries', () => {
  it('rejects unknown storage versions and duplicate Task identities', () => {
    expect(
      safeParse(TaskStoreSchema, { version: 2, tasks: [task] }).success,
    ).toBe(true);
    expect(
      safeParse(TaskStoreSchema, { version: 1, tasks: [task] }).success,
    ).toBe(false);
    expect(
      safeParse(TaskStoreSchema, { version: 3, tasks: [task] }).success,
    ).toBe(false);
    expect(
      safeParse(TaskStoreSchema, { version: 2, tasks: [task, task] }).success,
    ).toBe(false);
  });
  it.each([
    [tab, tab],
    [tab, { ...tab, tabId: 2, taskId: otherId }],
    [tab, { ...tab, tabId: 2, groupId: 11 }],
  ])('rejects conflicting tab/group ownership %#', (tabs) => {
    expect(
      safeParse(SessionStoreSchema, { version: 1, tabs, tools: [] }).success,
    ).toBe(false);
  });
  it('permits independent Task groups and detached historical membership', () => {
    expect(
      safeParse(SessionStoreSchema, {
        version: 1,
        tabs: [
          tab,
          { ...tab, tabId: 2, groupId: 11, taskId: otherId },
          { ...tab, tabId: 3, groupId: 12, membership: 'detached' },
        ],
        tools: [],
      }).success,
    ).toBe(true);
  });
  it('rejects sensitive payload fields in activity records and safe errors', () => {
    const event = {
      id: taskId,
      timestamp: 1,
      type: 'TOOL_CALL_FAILED',
      taskId,
    };
    expect(safeParse(TraceEventSchema, event).success).toBe(true);
    expect(
      safeParse(TraceEventSchema, {
        ...event,
        arguments: { password: 'secret' },
      }).success,
    ).toBe(false);
    expect(safeError(new Error('secret'))).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'An internal error occurred.',
      nextAction: 'INSPECT_ERROR',
    });
  });
});

it('rejects unsafe error context and conflicting recovery hints', () => {
  const error = protocolError('HOST_PERMISSION_REQUIRED');
  expect(
    safeParse(ProtocolErrorSchema, {
      ...error,
      context: { taskId, tabId: 1, origin: 'https://example.test' },
    }).success,
  ).toBe(true);
  for (const origin of [
    'https://user:password@example.test',
    'https://example.test/path?secret=value',
    'javascript:alert(1)',
  ]) {
    expect(
      safeParse(ProtocolErrorSchema, { ...error, context: { taskId, origin } })
        .success,
    ).toBe(false);
  }
  expect(
    safeParse(ProtocolErrorSchema, { ...error, nextAction: 'WAIT_AND_RETRY' })
      .success,
  ).toBe(false);
  expect(
    safeParse(ProtocolErrorSchema, {
      ...error,
      context: { taskId, arguments: { secret: 'value' } },
    }).success,
  ).toBe(false);
});

import { DomainError } from './errors.js';
import type { ConnectionId, TaskId } from './ids.js';

export const MAX_TASK_TITLE_LENGTH = 200;
export const PAUSE_REASONS = [
  'USER_CLOSED_WORKSPACE',
  'USER_REQUESTED',
  'GATEWAY_DISCONNECTED',
  'AGENT_SWITCH',
] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export type TaskState =
  | { readonly status: 'CREATED' }
  | { readonly status: 'RUNNING' }
  | { readonly status: 'PAUSED'; readonly reason: PauseReason }
  | { readonly status: 'COMPLETED' }
  | { readonly status: 'FAILED'; readonly reason: 'RUNTIME_ERROR' };

export const MAX_TASK_DESCRIPTION_LENGTH = 500;
export const MAX_TASK_PLAN_STEPS = 10;
export const MAX_TASK_PLAN_STEP_LENGTH = 200;

export interface Task {
  readonly id: TaskId;
  readonly title: string;
  readonly description?: string;
  readonly plan?: readonly string[];
  readonly ownerConnectionId: ConnectionId;
  readonly state: TaskState;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type TaskCommand =
  | { readonly type: 'start' }
  | { readonly type: 'pause'; readonly reason: PauseReason }
  | { readonly type: 'resume' }
  | { readonly type: 'complete' }
  | { readonly type: 'fail' };

function assertTimestamp(at: number, earliest: number): void {
  if (!Number.isSafeInteger(at) || at < earliest) {
    throw new DomainError('INVALID_ARGUMENT');
  }
}

export function createTask(input: {
  readonly id: TaskId;
  readonly title: string;
  readonly description?: string;
  readonly plan?: readonly string[];
  readonly ownerConnectionId: ConnectionId;
  readonly at: number;
}): Task {
  assertTimestamp(input.at, 0);
  if (!input.title.trim() || input.title.length > MAX_TASK_TITLE_LENGTH) {
    throw new DomainError('INVALID_ARGUMENT');
  }
  if (
    input.description !== undefined &&
    input.description.length > MAX_TASK_DESCRIPTION_LENGTH
  )
    throw new DomainError('INVALID_ARGUMENT');
  if (
    input.plan !== undefined &&
    (input.plan.length > MAX_TASK_PLAN_STEPS ||
      input.plan.some(
        (step) => !step.trim() || step.length > MAX_TASK_PLAN_STEP_LENGTH,
      ))
  )
    throw new DomainError('INVALID_ARGUMENT');
  return {
    id: input.id,
    title: input.title,
    ...(input.description !== undefined
      ? { description: input.description }
      : {}),
    ...(input.plan !== undefined ? { plan: input.plan } : {}),
    ownerConnectionId: input.ownerConnectionId,
    state: { status: 'CREATED' },
    createdAt: input.at,
    updatedAt: input.at,
  };
}

export function requireTaskOwner(
  task: Task | undefined,
  connectionId: ConnectionId,
): Task {
  if (!task) throw new DomainError('TASK_NOT_FOUND');
  if (task.ownerConnectionId !== connectionId)
    throw new DomainError('TASK_NOT_OWNED');
  return task;
}

export function requireTaskOperation(
  task: Task | undefined,
  connectionId: ConnectionId,
  operation: 'inspect' | 'open_tab' | 'use_tab' | 'manage_tab',
): Task {
  const owned = requireTaskOwner(task, connectionId);
  if (operation === 'inspect') return owned;
  switch (owned.state.status) {
    case 'CREATED':
      if (operation === 'open_tab') return owned;
      throw new DomainError('TASK_NOT_RUNNING');
    case 'RUNNING':
      return owned;
    case 'PAUSED':
      if (operation === 'manage_tab') return owned;
      throw new DomainError('TASK_PAUSED');
    case 'COMPLETED':
      throw new DomainError('TASK_COMPLETED');
    case 'FAILED':
      throw new DomainError('TASK_FAILED');
    default:
      return unreachable(owned.state);
  }
}

export function transitionTask(
  task: Task | undefined,
  connectionId: ConnectionId,
  command: TaskCommand,
  at: number,
): Task {
  const owned = requireTaskOwner(task, connectionId);
  assertTimestamp(at, owned.updatedAt);
  const state = nextState(owned.state, command);
  return { ...owned, state, updatedAt: at };
}

const allowedCommands: Record<
  TaskState['status'],
  readonly TaskCommand['type'][]
> = {
  CREATED: ['start', 'complete', 'fail'],
  RUNNING: ['pause', 'complete', 'fail'],
  PAUSED: ['resume', 'complete', 'fail'],
  COMPLETED: ['resume'],
  FAILED: [],
};

function nextState(state: TaskState, command: TaskCommand): TaskState {
  if (!allowedCommands[state.status].includes(command.type)) {
    throw new DomainError('INVALID_TASK_TRANSITION');
  }
  switch (command.type) {
    case 'start':
    case 'resume':
      return { status: 'RUNNING' };
    case 'pause':
      return { status: 'PAUSED', reason: command.reason };
    case 'complete':
      return { status: 'COMPLETED' };
    case 'fail':
      return { status: 'FAILED', reason: 'RUNTIME_ERROR' };
    default:
      return unreachable(command);
  }
}

function unreachable(value: never): never {
  throw new Error(`Unhandled domain variant: ${String(value)}`);
}

export const TASK_CONTROL_ACTIONS = ['pause', 'resume', 'complete'] as const;
export type TaskControlAction = (typeof TASK_CONTROL_ACTIONS)[number];
export function taskControlActions(
  status: TaskState['status'],
): TaskControlAction[] {
  return TASK_CONTROL_ACTIONS.filter((action) =>
    allowedCommands[status].includes(action),
  );
}

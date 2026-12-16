import { DomainError } from './errors.js';
import type { ConnectionId, TaskId } from './ids.js';
import { requireTaskOperation } from './task.js';
import type { Task } from './task.js';

// Transient membership; the tab ID is never persisted as Task identity.
export interface TaskTab {
  readonly taskId: TaskId;
  readonly tabId: number;
  readonly attachedAt: number;
  readonly membership: 'attached' | 'detached';
}

export function createTaskTab(
  task: Task,
  connectionId: ConnectionId,
  tabId: number,
  at: number,
  operation: 'open_tab' | 'manage_tab' = 'open_tab',
): TaskTab {
  requireTaskOperation(task, connectionId, operation);
  if (
    !Number.isSafeInteger(tabId) ||
    tabId < 0 ||
    !Number.isSafeInteger(at) ||
    at < task.updatedAt
  ) {
    throw new DomainError('INVALID_ARGUMENT');
  }
  return { taskId: task.id, tabId, attachedAt: at, membership: 'attached' };
}

export function requireOwnedTab(
  task: Task | undefined,
  connectionId: ConnectionId,
  tab: TaskTab | undefined,
  operation: 'use_tab' | 'manage_tab' = 'use_tab',
): TaskTab {
  const owned = requireTaskOperation(task, connectionId, operation);
  if (!tab) throw new DomainError('TAB_NOT_FOUND');
  if (tab.taskId !== owned.id || tab.membership !== 'attached') {
    throw new DomainError('TAB_NOT_OWNED');
  }
  return tab;
}

export function detachTaskTab(tab: TaskTab): TaskTab {
  return { ...tab, membership: 'detached' };
}

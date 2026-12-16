import type { SessionStore, TaskDto } from '@agent-tabset/protocol';
import {
  normalizeLegacyTaskStore,
  parse,
  safeParse,
  SessionStoreSchema,
  TaskStoreSchema,
} from '@agent-tabset/protocol';

import type { RuntimeRepository } from './ports.js';

export class ChromeRuntimeRepository implements RuntimeRepository {
  async loadTasks(): Promise<TaskDto[]> {
    const stored: unknown = (await chrome.storage.local.get('tasks'))['tasks'];
    if (stored === undefined) return [];
    const direct = safeParse(TaskStoreSchema, stored);
    if (direct.success) return direct.output.tasks;
    return parse(TaskStoreSchema, {
      version: 2,
      tasks: normalizeLegacyTaskStore(stored),
    }).tasks;
  }
  async saveTasks(tasks: TaskDto[]): Promise<void> {
    await chrome.storage.local.set({
      tasks: parse(TaskStoreSchema, { version: 2, tasks }),
    });
  }
  async loadSession(): Promise<SessionStore> {
    const stored: unknown = (await chrome.storage.session.get('runtime'))[
      'runtime'
    ];
    return stored === undefined
      ? { version: 1, tabs: [], tools: [] }
      : parse(SessionStoreSchema, stored);
  }
  async saveSession(session: SessionStore): Promise<void> {
    await chrome.storage.session.set({
      runtime: parse(SessionStoreSchema, session),
    });
  }
}

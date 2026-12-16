import { RuntimeAttentionSchema, parse } from '@agent-tabset/protocol';
import type {
  RuntimeAttention,
  RuntimeIssue,
  SessionStore,
  RuntimeTab,
  TaskDto,
  AdapterView,
} from '@agent-tabset/protocol';

export interface AttentionInput {
  tasks: TaskDto[];
  session: SessionStore;
  live: RuntimeTab[];
  adapters: AdapterView[];
  userScriptsAvailable: boolean;
  hasPermission(url: string): Promise<boolean>;
}
export async function deriveRuntimeAttention(
  input: AttentionInput,
): Promise<RuntimeAttention> {
  const issues: RuntimeIssue[] = [];
  const liveById = new Map(input.live.map((item) => [item.tabId, item]));
  const taskTabs: Array<{ task: TaskDto; tabs: RuntimeTab[] }> = [];
  const origins = new Set<string>();
  for (const task of input.tasks) {
    if (task.state.status !== 'RUNNING' && task.state.status !== 'PAUSED')
      continue;
    const tabs = input.session.tabs
      .filter((tab) => tab.taskId === task.id && tab.membership === 'attached')
      .flatMap((tab) => {
        const live = liveById.get(tab.tabId);
        return live?.url && live.groupId === tab.groupId ? [live] : [];
      });
    taskTabs.push({ task, tabs });
    for (const tab of tabs) if (tab.url) origins.add(new URL(tab.url).origin);
  }
  const grants = new Map<string, boolean>(
    await Promise.all(
      [...origins].map(async (origin): Promise<[string, boolean]> => [
        origin,
        await input.hasPermission(origin),
      ]),
    ),
  );
  for (const { task, tabs } of taskTabs) {
    for (const tab of tabs)
      if (tab.url) {
        const origin = new URL(tab.url).origin;
        if (!grants.get(origin))
          issues.push({
            kind: 'permission_required',
            taskId: task.id,
            tabId: tab.tabId,
            origin,
          });
      }
  }
  for (const adapter of input.adapters)
    if (adapter.integrity === 'failed')
      issues.push({
        kind: 'adapter_integrity',
        adapterId: adapter.manifest.id,
      });
  if (
    !input.userScriptsAvailable &&
    input.adapters.some((item) => item.enabled)
  )
    issues.push({ kind: 'user_scripts_unavailable' });
  return parse(RuntimeAttentionSchema, {
    source: 'runtime',
    available: true,
    issues,
  });
}
export class RuntimeAttentionController {
  private revision = 0;
  private committedRevision = 0;
  private ownedTabs = new Set<number>();
  private queue: Promise<void> = Promise.resolve();
  private cached: RuntimeAttention = {
    source: 'runtime',
    available: false,
    issues: [],
  };
  constructor(
    private readonly read: () => Promise<AttentionInput>,
    private readonly changed: () => void,
  ) {}
  snapshot(): RuntimeAttention {
    return this.cached;
  }
  relevantTab(tabId: number): boolean {
    return (
      !this.cached.available ||
      this.revision !== this.committedRevision ||
      this.ownedTabs.has(tabId)
    );
  }
  async readCurrent(): Promise<RuntimeAttention> {
    await this.queue;
    if (!this.cached.available) await this.refresh();
    return this.cached;
  }
  refresh(): Promise<void> {
    const revision = ++this.revision;
    const update = async () => {
      if (revision !== this.revision) return;
      let state: RuntimeAttention;
      let ownedTabs = new Set<number>();
      try {
        const input = await this.read();
        const tasks = new Set(
          input.tasks
            .filter(
              (task) =>
                task.state.status === 'RUNNING' ||
                task.state.status === 'PAUSED',
            )
            .map((task) => task.id),
        );
        ownedTabs = new Set(
          input.session.tabs
            .filter(
              (tab) => tasks.has(tab.taskId) && tab.membership === 'attached',
            )
            .map((tab) => tab.tabId),
        );
        state = await deriveRuntimeAttention(input);
      } catch {
        state = { source: 'runtime', available: false, issues: [] };
      }
      if (revision !== this.revision) return;
      const changed = JSON.stringify(state) !== JSON.stringify(this.cached);
      this.ownedTabs = ownedTabs;
      this.committedRevision = revision;
      this.cached = state;
      if (changed) this.changed();
    };
    const result = this.queue.then(update, update);
    this.queue = result.catch(() => {});
    return result;
  }
}

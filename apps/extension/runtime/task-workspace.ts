import { reconcileMembership } from './reconciliation.js';
import { createTaskTab, transitionTask } from '@agent-tabset/domain';
import { MAX_LIST_ITEMS } from '@agent-tabset/protocol';
import type {
  AdapterRisk,
  RuntimeTab,
  SessionStore,
  TaskDto,
} from '@agent-tabset/protocol';
import type {
  RuntimeRepository,
  BrowserTab,
  BrowserWorkspace,
} from './ports.js';
import {
  domain,
  project,
  safeOrigin,
  safePageTitle,
} from './task-projection.js';
import type { TaskActivity } from './task-activity.js';
import type { Membership } from '@agent-tabset/protocol';

export interface WorkspaceState {
  tasks: TaskDto[];
  session: SessionStore;
  live: ReadonlyMap<number, BrowserTab>;
}

// All methods run inside TaskRuntime's serialized authorization and commit queue.
export class TaskWorkspace {
  constructor(
    private readonly repository: RuntimeRepository,
    private readonly browser: BrowserWorkspace,
    private readonly activity: TaskActivity,
    private readonly clearDetachedProgress: (
      members: ReadonlyMap<number, Membership>,
    ) => void,
  ) {}
  async reconcile(): Promise<WorkspaceState> {
    const [tasks, session, listed] = await Promise.all([
      this.repository.loadTasks(),
      this.repository.loadSession(),
      this.browser.list(),
    ]);
    const previousTabs = [...session.tabs];
    const live = new Map(listed.map((tab) => [tab.tabId, tab]));
    const adopted = await this.adoptOpenedTabs(tasks, session, live);
    const traces: Array<() => Promise<void>> = [];
    const { currentTabsById, attachedTasks, sessionChanged } =
      reconcileMembership(tasks, session, live);
    this.clearDetachedProgress(currentTabsById);
    for (const previous of previousTabs) {
      const current = currentTabsById.get(previous.tabId);
      if (!current)
        traces.push(() =>
          this.activity.record('TAB_CLOSED', previous.taskId, previous.tabId),
        );
      else if (
        previous.membership === 'attached' &&
        current.membership === 'detached'
      ) {
        const liveTab = live.get(previous.tabId);
        const origin = safeOrigin(liveTab?.url);
        const pageTitle = safePageTitle(liveTab?.title, liveTab?.url);
        traces.push(() =>
          this.activity.record(
            'TAB_DETACHED',
            previous.taskId,
            previous.tabId,
            undefined,
            {
              ...(origin ? { origin } : {}),
              ...(pageTitle ? { pageTitle } : {}),
            },
          ),
        );
      }
    }
    let changed = false;
    for (let index = 0; index < tasks.length; index++) {
      const task = tasks[index];
      if (!task) continue;
      const hasTabs = attachedTasks.has(task.id);
      if (task.state.status === 'RUNNING' && !hasTabs) {
        tasks[index] = project(
          task,
          transitionTask(
            domain(task),
            task.owner.connectionId,
            { type: 'pause', reason: 'USER_CLOSED_WORKSPACE' },
            Math.max(Date.now(), task.updatedAt),
          ),
        );
        traces.push(() =>
          this.activity.record(
            'TASK_STATUS_CHANGED',
            task.id,
            undefined,
            undefined,
            {
              status: 'PAUSED',
            },
          ),
        );
        changed = true;
      } else if (task.state.status === 'CREATED' && hasTabs) {
        tasks[index] = project(
          task,
          transitionTask(
            domain(task),
            task.owner.connectionId,
            { type: 'start' },
            Math.max(Date.now(), task.updatedAt),
          ),
        );
        traces.push(() =>
          this.activity.record(
            'TASK_STATUS_CHANGED',
            task.id,
            undefined,
            undefined,
            {
              status: 'RUNNING',
            },
          ),
        );
        changed = true;
      }
    }
    if (changed) await this.repository.saveTasks(tasks);
    if (sessionChanged || adopted.length)
      await this.repository.saveSession(session);
    // Emit traces only after reconciled state commits.
    for (const { task, tab } of adopted) await this.recordOpened(task, tab);
    for (const emit of traces) await emit();
    return { tasks, session, live };
  }
  private async adoptOpenedTabs(
    tasks: TaskDto[],
    session: SessionStore,
    liveById: Map<number, BrowserTab>,
  ) {
    const queue = session.tabs.filter(
      (member) => member.membership === 'attached',
    );
    // Only a live attached member can vouch for a Chrome group. Never use
    // a stored group ID or a group title alone to establish ownership.
    const anchors = new Map<number, number>();
    for (const member of queue) {
      if (liveById.get(member.tabId)?.groupId === member.groupId)
        anchors.set(member.groupId, member.tabId);
    }
    const known = new Map(session.tabs.map((member) => [member.tabId, member]));
    const children = new Map<number, BrowserTab[]>();
    for (const tab of liveById.values()) {
      if (
        known.get(tab.tabId)?.membership === 'attached' ||
        tab.pinned ||
        (!tab.url && !tab.navigationPending)
      )
        continue;
      const source =
        tab.groupId === -1 ? tab.openerTabId : anchors.get(tab.groupId);
      if (source === undefined) continue;
      const siblings = children.get(source) ?? [];
      siblings.push(tab);
      children.set(source, siblings);
    }
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const adopted: { task: TaskDto; tab: BrowserTab }[] = [];
    // Traverse from verified members so a child can itself open another tab
    // before the next scan, regardless of Chrome's tab ordering.
    for (const member of queue) {
      const opener = liveById.get(member.tabId);
      if (member.groupId !== opener?.groupId) continue;
      const task = tasksById.get(member.taskId);
      if (
        !task ||
        (task.state.status !== 'RUNNING' && task.state.status !== 'CREATED')
      )
        continue;
      for (const candidate of children.get(opener.tabId) ?? []) {
        if (candidate.windowId !== opener.windowId) continue;
        const previous = known.get(candidate.tabId);
        if (
          previous &&
          (previous.taskId !== task.id || candidate.groupId !== member.groupId)
        )
          continue;
        if (!previous && session.tabs.length >= MAX_LIST_ITEMS) continue;
        const tab = await (
          candidate.groupId === member.groupId
            ? this.browser.groupOpenedTab(opener, candidate.tabId, 'group')
            : this.browser.groupOpenedTab(opener, candidate.tabId)
        ).catch(() => undefined);
        if (!tab) continue;
        queue.push(this.attach(task, session, tab, previous));
        liveById.set(candidate.tabId, tab);
        adopted.push({ task, tab });
      }
    }
    return adopted;
  }

  private attach(
    task: TaskDto,
    session: SessionStore,
    tab: BrowserTab,
    previous?: Membership,
  ) {
    const member = createTaskTab(
      domain(task),
      task.owner.connectionId,
      tab.tabId,
      Math.max(Date.now(), task.updatedAt),
    );
    const attached = { ...member, groupId: tab.groupId };
    if (previous) Object.assign(previous, attached);
    else session.tabs.push(attached);
    return attached;
  }

  private recordOpened(task: TaskDto, tab: RuntimeTab) {
    const origin = safeOrigin(tab.url);
    return this.activity
      .record('TAB_OPENED', task.id, tab.tabId, undefined, {
        actor: 'runtime',
        ...(origin ? { origin } : {}),
      })
      .catch(() => {});
  }
  async followOpenedTab(
    task: TaskDto,
    source: RuntimeTab,
    session: SessionStore,
    live: WorkspaceState['live'],
    tabId: number,
    signal: AbortSignal,
    risk: AdapterRisk | undefined,
  ) {
    if (signal.aborted) return undefined;
    const existing = session.tabs.find((member) => member.tabId === tabId);
    if (existing) {
      // Reconciliation may already have adopted the tab while the provider ran.
      if (existing.taskId !== task.id || existing.membership !== 'attached')
        return undefined;
      if (risk)
        await this.browser.focus(tabId, existing.groupId, risk).catch(() => {});
      const current = live.get(tabId);
      return {
        taskId: task.id,
        tabId,
        ...(current?.url ? { url: current.url } : {}),
      };
    }
    if (session.tabs.length >= MAX_LIST_ITEMS) return undefined;
    const tab = await this.browser.groupOpenedTab(source, tabId, 'follow');
    if (!tab || signal.aborted) return undefined;
    this.attach(task, session, tab);
    await this.repository.saveSession(session);
    if (risk && !signal.aborted)
      await this.browser.focus(tabId, tab.groupId, risk).catch(() => {});
    await this.recordOpened(task, tab);
    return { taskId: task.id, tabId, ...(tab.url ? { url: tab.url } : {}) };
  }
}

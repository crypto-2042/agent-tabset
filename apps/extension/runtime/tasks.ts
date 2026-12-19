import {
  REQUEST_TIMEOUT_MS,
  EXTENSION_RESPONSE_MARGIN_MS,
  PROTOCOL_VERSION,
} from '@agent-tabset/protocol';
import type { AdapterRepository } from './adapters.js';
import { ProviderScheduler, RUNTIME_LIMITS } from './scheduler.js';
import {
  createTask,
  createTaskTab,
  requireOwnedTab,
  requireTaskOperation,
  requireTaskOwner,
  transitionTask,
} from '@agent-tabset/domain';
import type { TaskControlAction, PauseReason } from '@agent-tabset/domain';
import {
  parse,
  protocolError,
  RpcResponseSchema,
  RuntimeFailure,
  safeError,
  toolRisk,
  TaskIdSchema,
  MAX_LIST_ITEMS,
} from '@agent-tabset/protocol';
import type {
  BrowserProgress,
  ErrorCode,
  ClientIdentity,
  ConnectionId,
  TaskId,
  RpcRequest,
  RpcResponse,
  TaskDto,
} from '@agent-tabset/protocol';
import type {
  RuntimeRepository,
  BrowserWorkspace,
  ActivityLog,
} from './ports.js';
import type { WebMcpProvider } from './webmcp.js';
import {
  domain,
  project,
  safeOrigin,
  safePageTitle,
} from './task-projection.js';
import { TaskActivity } from './task-activity.js';
import type { WorkspaceState } from './task-workspace.js';
import { TaskWorkspace } from './task-workspace.js';
import {
  cancellationError,
  DeferredProvider,
  ProviderTransactions,
} from './provider-transactions.js';

export class TaskRuntime {
  private readonly progress = new Map<
    RpcRequest,
    { progress: BrowserProgress; tabId?: number }
  >();
  private readonly scheduler = new ProviderScheduler();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly pending = new Set<{
    taskId?: TaskId;
    owner: ConnectionId;
    control: boolean;
    controller: AbortController;
    tabId?: number;
    provider: boolean;
    origin: string | undefined;
    call: boolean;
  }>();

  private readonly activity: TaskActivity;
  private readonly providers: ProviderTransactions;
  private readonly workspace: TaskWorkspace;
  constructor(
    private readonly repository: RuntimeRepository,
    private readonly browser: BrowserWorkspace,
    webmcp: WebMcpProvider,
    activity: ActivityLog,
    private readonly progressChanged: () => void = () => {},
    private readonly adapters?: Pick<AdapterRepository, 'summaries'>,
  ) {
    this.activity = new TaskActivity(activity);
    this.workspace = new TaskWorkspace(
      repository,
      browser,
      this.activity,
      (currentTabsById) => {
        for (const [request, progress] of this.progress)
          if (
            progress.tabId !== undefined &&
            currentTabsById.get(progress.tabId)?.membership !== 'attached'
          )
            this.clearProgress(request);
      },
    );
    this.providers = new ProviderTransactions(
      repository,
      browser,
      webmcp,
      this.activity,
      this.workspace,
      (action) => this.serial(action),
    );
  }

  browserProgress(): BrowserProgress[] {
    const latest = new Map<TaskId, BrowserProgress>();
    for (const { progress } of this.progress.values())
      latest.set(progress.taskId, progress);
    return [...latest.values()];
  }

  private clearProgress(request: RpcRequest): void {
    if (this.progress.delete(request)) this.progressChanged();
  }

  private cancelTask(taskId: TaskId, owner?: ConnectionId): void {
    for (const ticket of this.pending) {
      if (
        !ticket.control &&
        ticket.taskId === taskId &&
        (owner === undefined || ticket.owner === owner)
      )
        ticket.controller.abort();
    }
  }
  disconnectOwner(owner: ConnectionId, switched = false): Promise<void> {
    for (const ticket of this.pending)
      if (ticket.owner === owner) ticket.controller.abort();
    return this.serial(() =>
      this.pauseOwners(
        new Set([owner]),
        switched ? 'AGENT_SWITCH' : 'GATEWAY_DISCONNECTED',
      ),
    );
  }
  retireLegacyConnections(): Promise<void> {
    return this.serial(async () => {
      const tasks = await this.repository.loadTasks();
      await this.pauseOwners(
        new Set(
          tasks
            .filter((task) => task.owner.connectionId[14] === '4')
            .map((task) => task.owner.connectionId),
        ),
        'GATEWAY_DISCONNECTED',
      );
    });
  }
  private async pauseOwners(
    owners: Set<ConnectionId>,
    reason: PauseReason = 'GATEWAY_DISCONNECTED',
  ): Promise<void> {
    const tasks = await this.repository.loadTasks();
    const affected = new Set(
      tasks
        .filter((task) => owners.has(task.owner.connectionId))
        .map((task) => task.id),
    );
    if (!affected.size) return;
    const session = await this.repository.loadSession();
    const keptTools = session.tools.filter(
      (tool) => !affected.has(tool.taskId),
    );
    if (keptTools.length !== session.tools.length) {
      session.tools = keptTools;
      await this.repository.saveSession(session);
    }
    let changed = false;
    for (let index = 0; index < tasks.length; index++) {
      const task = tasks[index];
      if (!task || !affected.has(task.id) || task.state.status !== 'RUNNING')
        continue;
      tasks[index] = project(
        task,
        transitionTask(
          domain(task),
          task.owner.connectionId,
          { type: 'pause', reason },
          Math.max(Date.now(), task.updatedAt),
        ),
      );
      changed = true;
    }
    if (changed) await this.repository.saveTasks(tasks);
  }
  // Called only after the background handler validates the exact Side Panel sender.
  controlTask(taskId: TaskId, action: TaskControlAction): Promise<void> {
    if (action !== 'resume') this.cancelTask(taskId);
    return this.serial(async () => {
      await this.changeTask(taskId, action);
    });
  }
  restorePages(taskId: TaskId, pages: string[]): Promise<void> {
    return this.serial(async () => {
      const { tasks, session, live } = await this.workspace.reconcile();
      const task = tasks.find((item) => item.id === taskId);
      if (task?.state.status !== 'PAUSED')
        throw new RuntimeFailure('INVALID_ARGUMENT');
      const members = session.tabs.filter(
        (t) => t.taskId === taskId && t.membership === 'attached',
      );
      let groupId = members[0]?.groupId;
      const attached = new Set(
        members.map((t) => live.get(t.tabId)?.url?.split(/[?#]/)[0]),
      );
      const missing = [...new Set(pages)].filter((page) => !attached.has(page));
      if (session.tabs.length + missing.length > MAX_LIST_ITEMS)
        throw new RuntimeFailure('STORAGE_LIMIT');
      for (const url of missing) {
        const tab = await this.browser.open(
          url,
          task.owner.client.type,
          groupId,
          task.owner.connectionId,
        );
        if (session.tabs.some((t) => t.tabId === tab.tabId))
          throw new RuntimeFailure('TAB_NOT_OWNED');
        try {
          const member = createTaskTab(
            domain(task),
            task.owner.connectionId,
            tab.tabId,
            Math.max(Date.now(), task.updatedAt),
            'manage_tab',
          );
          groupId = tab.groupId;
          session.tabs.push({ ...member, groupId });
          await this.repository.saveSession(session);
        } catch (error) {
          await this.browser.close(tab.tabId, tab.groupId);
          throw error;
        }
        await this.activity
          .record('TAB_OPENED', taskId, tab.tabId, undefined, {
            origin: new URL(url).origin,
          })
          .catch(() => {});
      }
    });
  }
  private async changeTask(
    taskId: TaskId,
    action: TaskControlAction,
    owner?: ConnectionId,
    state?: WorkspaceState,
    context?: { nextStep?: string; summary?: string },
  ): Promise<TaskDto> {
    const { tasks, session } = state ?? (await this.workspace.reconcile());
    const index = tasks.findIndex((task) => task.id === taskId);
    const task = tasks[index];
    if (!task) throw new RuntimeFailure('TASK_NOT_FOUND');
    const connectionId = owner ?? task.owner.connectionId;
    const updated = project(
      task,
      transitionTask(
        domain(task),
        connectionId,
        action === 'pause'
          ? { type: 'pause', reason: 'USER_REQUESTED' }
          : { type: action },
        Math.max(Date.now(), task.updatedAt),
      ),
    );
    if (
      action === 'resume' &&
      !session.tabs.some(
        (tab) => tab.taskId === taskId && tab.membership === 'attached',
      )
    )
      throw new RuntimeFailure('INVALID_TASK_TRANSITION', { taskId });
    if (action === 'resume') {
      delete updated.summary;
      if (context?.nextStep !== undefined)
        updated.nextStep = context.nextStep.trim();
    }
    if (action === 'complete' && context?.summary !== undefined)
      updated.summary = context.summary.trim();
    // Pause/resume invalidate callable handles, including after a partial storage
    // failure. Complete keeps the discovered metadata so the panel can still
    // explain what the task used; the lifecycle guard rejects every tool call.
    if (action === 'pause' || action === 'resume') {
      session.tools = session.tools.filter((tool) => tool.taskId !== taskId);
      await this.repository.saveSession(session);
    }
    tasks[index] = updated;
    await this.repository.saveTasks(tasks);
    await this.activity.record(
      'TASK_STATUS_CHANGED',
      taskId,
      undefined,
      undefined,
      {
        status: updated.state.status,
      },
    );
    return updated;
  }
  private async taskContext(taskId: TaskId) {
    const context = await this.workspace.reconcile();
    const task = context.tasks.find((task) => task.id === taskId);
    if (!task) throw new RuntimeFailure('TASK_NOT_FOUND');
    return { ...context, task };
  }
  deleteTask(taskId: TaskId): Promise<void> {
    this.cancelTask(taskId);
    return this.removeTasks([taskId], true, false);
  }
  deleteHistory(taskIds: TaskId[], closeTabs: boolean): Promise<void> {
    return this.removeTasks(taskIds, closeTabs, true);
  }
  private removeTasks(
    taskIds: TaskId[],
    closeTabs: boolean,
    finishedOnly: boolean,
  ): Promise<void> {
    return this.serial(async () => {
      const tasks = await this.repository.loadTasks();
      const ids = new Set(taskIds);
      const targets = tasks.filter((task) => ids.has(task.id));
      if (targets.length !== taskIds.length || !targets.length)
        throw new RuntimeFailure(
          finishedOnly ? 'REVIEW_CHANGED' : 'TASK_NOT_FOUND',
        );
      if (
        finishedOnly &&
        targets.some(
          (task) =>
            task.state.status !== 'COMPLETED' && task.state.status !== 'FAILED',
        )
      )
        throw new RuntimeFailure('REVIEW_CHANGED');
      const session = await this.repository.loadSession();
      // Close only tabs still in their owned group; a tab the user moved out is
      // left alone. The session rows and cached tools go away regardless.
      const live = closeTabs ? await this.browser.list() : [];
      const liveById = new Map(live.map((tab) => [tab.tabId, tab]));
      const members = session.tabs.filter((tab) => ids.has(tab.taskId));
      for (const member of members) {
        if (member.membership !== 'attached') continue;
        const actual = liveById.get(member.tabId);
        if (actual?.groupId !== member.groupId) continue;
        try {
          await this.browser.close(member.tabId, member.groupId);
        } catch {
          // The tab may already be gone or moved; deletion still wins.
        }
      }
      session.tabs = session.tabs.filter((tab) => !ids.has(tab.taskId));
      session.tools = session.tools.filter((tool) => !ids.has(tool.taskId));
      await this.repository.saveSession(session);
      await this.repository.saveTasks(
        tasks.filter((task) => !ids.has(task.id)),
      );
    });
  }
  reviewSiteAccess(
    taskId: TaskId,
    tabId: number,
    origin: string,
    verify = false,
  ) {
    return this.serial(async () => {
      const { task, session, live } = await this.taskContext(taskId);
      const member = session.tabs.find((tab) => tab.tabId === tabId);
      requireOwnedTab(
        domain(task),
        task.owner.connectionId,
        member,
        'manage_tab',
      );
      const tab = live.get(tabId);
      if (!tab?.url || tab.groupId !== member?.groupId)
        throw new RuntimeFailure('TAB_NOT_OWNED');
      if (new URL(tab.url).origin !== origin)
        throw new RuntimeFailure('REVIEW_CHANGED');
      if (verify && !(await this.browser.hasPermission(tab.url)))
        throw new RuntimeFailure('HOST_PERMISSION_REQUIRED', {
          taskId,
          tabId,
          origin,
        });
      return { taskId, tabId, origin };
    });
  }
  controlTab(
    taskId: TaskId,
    tabId: number,
    action: 'focus' | 'close',
  ): Promise<void> {
    return this.serial(async () => {
      const context = await this.taskContext(taskId);
      await this.manageTab(
        taskId,
        tabId,
        action,
        context.task.owner.connectionId,
        context,
      );
    });
  }
  private async manageTab(
    taskId: TaskId,
    tabId: number,
    action: 'focus' | 'close',
    owner: ConnectionId,
    state?: WorkspaceState,
  ): Promise<void> {
    const context = state ?? (await this.workspace.reconcile());
    const task = context.tasks.find((item) => item.id === taskId);
    if (!task) throw new RuntimeFailure('TASK_NOT_FOUND');
    const { session, live } = context;
    const member = session.tabs.find((tab) => tab.tabId === tabId);
    requireOwnedTab(domain(task), owner, member, 'manage_tab');
    const tab = live.get(tabId);
    if (!tab?.url || tab.groupId !== member?.groupId)
      throw new RuntimeFailure('TAB_NOT_OWNED');
    if (action === 'focus') {
      await this.browser.focus(tabId, tab.groupId, 'explicit');
      return;
    }
    await this.browser.close(tabId, tab.groupId);
    await this.workspace.reconcile();
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.then(action, action);
    this.queue = next.catch(() => {});
    return next;
  }
  permissionsRemoved(patterns: string[]): Promise<void> {
    // Chrome host grants cover every port. Unknown and wildcard removals invalidate all.
    const hosts = new Set<string>();
    for (const pattern of patterns) {
      const origin = safeOrigin(pattern);
      if (
        !origin ||
        pattern.indexOf('*') !== pattern.length - 1 ||
        !pattern.endsWith('/*')
      )
        return this.control(
          () => Promise.resolve(),
          'HOST_PERMISSION_REQUIRED',
        );
      hosts.add(new URL(origin).hostname);
    }
    return this.control(
      () => Promise.resolve(),
      'HOST_PERMISSION_REQUIRED',
      (origin) => hosts.has(new URL(origin).hostname),
    );
  }
  control(
    action: () => Promise<void>,
    cancellation: ErrorCode = 'REQUEST_CANCELLED',
    affected: (origin: string) => boolean = () => true,
  ): Promise<void> {
    for (const ticket of this.pending)
      if (ticket.provider && (!ticket.origin || affected(ticket.origin)))
        ticket.controller.abort(new RuntimeFailure(cancellation));
    return this.serial(async () => {
      try {
        await action();
      } finally {
        const session = await this.repository.loadSession();
        session.tools = session.tools.filter((tool) => !affected(tool.origin));
        await this.repository.saveSession(session);
      }
    });
  }
  initialize(): Promise<void> {
    return this.serial(async () => {
      const session = await this.repository.loadSession();
      session.tools = [];
      await this.repository.saveSession(session);
      await this.workspace.reconcile();
    });
  }
  reconcile(): Promise<void> {
    return this.serial(async () => {
      await this.workspace.reconcile();
    });
  }
  invalidate(tabId: number, openedTarget = false): Promise<void> {
    // Navigation may be a legitimate call outcome. Hide its progress without
    // changing whether the call itself reports navigation_triggered.
    for (const [request, progress] of this.progress)
      if (progress.tabId === tabId) this.clearProgress(request);
    for (const ticket of this.pending)
      if (ticket.tabId === tabId && !ticket.call) ticket.controller.abort();
    return this.serial(async () => {
      const session = await this.repository.loadSession();
      const tracked = session.tabs.some((tab) => tab.tabId === tabId);
      const keptTools = session.tools.filter((tool) => tool.tabId !== tabId);
      const toolsChanged = keptTools.length !== session.tools.length;
      if (!tracked && !toolsChanged && !openedTarget) return;
      if (toolsChanged) {
        session.tools = keptTools;
        await this.repository.saveSession(session);
      }
      await this.workspace.reconcile();
    });
  }
  handle(
    request: RpcRequest,
    client: ClientIdentity,
    signal: AbortSignal,
  ): Promise<RpcResponse> {
    const isControl =
      request.method === 'browser_task_pause' ||
      request.method === 'browser_task_resume' ||
      request.method === 'browser_task_complete';
    const provider =
      request.method === 'browser_webmcp_discover' ||
      request.method === 'browser_webmcp_call';
    const taskId =
      'taskId' in request.params ? request.params.taskId : undefined;
    const sameKind = [...this.pending].filter(
      (ticket) => ticket.control === isControl,
    );
    const overflow =
      sameKind.length >=
        (isControl ? RUNTIME_LIMITS.controls : RUNTIME_LIMITS.outstanding) ||
      sameKind.filter((ticket) => ticket.owner === request.connectionId)
        .length >=
        (isControl ? RUNTIME_LIMITS.controlsPerPeer : RUNTIME_LIMITS.perPeer) ||
      (!isControl &&
        taskId !== undefined &&
        sameKind.filter(
          (ticket) =>
            ticket.owner === request.connectionId && ticket.taskId === taskId,
        ).length >= RUNTIME_LIMITS.perTask);
    if (signal.aborted || overflow)
      return Promise.resolve(
        parse(RpcResponseSchema, {
          protocolVersion: PROTOCOL_VERSION,
          id: request.id,
          connectionId: request.connectionId,
          method: request.method,
          status: 'error',
          error: protocolError(
            signal.aborted ? 'REQUEST_CANCELLED' : 'RESOURCE_LIMIT',
          ),
        }),
      );
    if (isControl && request.method !== 'browser_task_resume')
      this.cancelTask(request.params.taskId, request.connectionId);
    const ticket = {
      origin: undefined as string | undefined,
      ...(taskId ? { taskId } : {}),
      owner: request.connectionId,
      control: isControl,
      controller: new AbortController(),
      provider,
      call: request.method === 'browser_webmcp_call',
      ...('tabId' in request.params ? { tabId: request.params.tabId } : {}),
    };
    this.pending.add(ticket);
    const deadlineAt = Math.min(
      request.deadlineAt ??
        Date.now() + REQUEST_TIMEOUT_MS - EXTENSION_RESPONSE_MARGIN_MS,
      Date.now() + REQUEST_TIMEOUT_MS - EXTENSION_RESPONSE_MARGIN_MS,
    );
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(
      () => deadlineController.abort(new RuntimeFailure('REQUEST_TIMEOUT')),
      Math.max(0, deadlineAt - Date.now()),
    );
    const executionSignal = AbortSignal.any([
      signal,
      ticket.controller.signal,
      deadlineController.signal,
    ]);
    const clearProgress = () => this.clearProgress(request);
    executionSignal.addEventListener('abort', clearProgress, { once: true });
    let foreground = false;
    const execute = async () => {
      if (Date.now() >= deadlineAt) throw new RuntimeFailure('REQUEST_TIMEOUT');
      if (executionSignal.aborted) throw cancellationError(executionSignal);
      const prepared = await this.serial(() =>
        this.dispatch(request, client, executionSignal, deadlineAt),
      );
      if (!(prepared instanceof DeferredProvider)) return prepared;
      ticket.origin = prepared.origin;
      return prepared.run(foreground);
    };
    return (async () => {
      const envelope = {
        protocolVersion: PROTOCOL_VERSION,
        id: request.id,
        connectionId: request.connectionId,
        method: request.method,
      };
      try {
        let result: unknown;
        if (provider || request.method === 'browser_tab_focus') {
          // Ownership precedes queue admission.
          foreground = await this.serial(async () => {
            if (executionSignal.aborted)
              throw cancellationError(executionSignal);
            const task = (await this.repository.loadTasks()).find(
              (task) => task.id === request.params.taskId,
            );
            requireTaskOwner(
              task ? domain(task) : undefined,
              request.connectionId,
            );
            if (request.method === 'browser_tab_focus') return true;
            if (request.method !== 'browser_webmcp_call') return false;
            const { taskId, tabId, toolId } = request.params;
            const tool = (await this.repository.loadSession()).tools.find(
              (item) =>
                item.taskId === taskId &&
                item.tabId === tabId &&
                item.id === toolId,
            );
            if (!tool) return true;
            // Scope revocation while queued. Dispatch still revalidates the live tab and grant.
            ticket.origin = tool.origin;
            const risk = toolRisk(tool);
            return this.browser.requiresActivation?.(risk) ?? risk !== 'READ';
          });
          result = await this.scheduler.run(
            request.connectionId,
            request.params.taskId,
            executionSignal,
            execute,
            foreground,
          );
        } else result = await execute();
        if (executionSignal.aborted) throw cancellationError(executionSignal);
        return parse(RpcResponseSchema, {
          ...envelope,
          status: 'success',
          result,
        });
      } catch (error) {
        return parse(RpcResponseSchema, {
          ...envelope,
          status: 'error',
          error: executionSignal.aborted
            ? protocolError(
                executionSignal.reason instanceof RuntimeFailure
                  ? executionSignal.reason.code
                  : 'REQUEST_CANCELLED',
              )
            : safeError(error),
        });
      }
    })().finally(() => {
      clearTimeout(deadlineTimer);
      executionSignal.removeEventListener('abort', clearProgress);
      clearProgress();
      this.pending.delete(ticket);
    });
  }
  private showProgress(
    request: RpcRequest,
    signal: AbortSignal,
    taskId: TaskId,
    operation: BrowserProgress['operation'],
    url: string | undefined,
    tabId?: number,
  ): void {
    if (signal.aborted) return;
    const origin = safeOrigin(url);
    this.progress.set(request, {
      progress: { taskId, operation, ...(origin ? { origin } : {}) },
      ...(tabId === undefined ? {} : { tabId }),
    });
    this.progressChanged();
  }

  private async dispatch(
    request: RpcRequest,
    client: ClientIdentity,
    signal: AbortSignal,
    deadlineAt = Date.now() + REQUEST_TIMEOUT_MS - EXTENSION_RESPONSE_MARGIN_MS,
  ): Promise<unknown> {
    if (Date.now() >= deadlineAt) throw new RuntimeFailure('REQUEST_TIMEOUT');
    if (request.method === 'browser_adapter_list')
      return { adapters: (await this.adapters?.summaries()) ?? [] };
    const { tasks, session, live } = await this.workspace.reconcile();
    if (signal.aborted) throw cancellationError(signal);
    if (request.method === 'bridge.hello')
      throw new RuntimeFailure('INVALID_ARGUMENT');
    if (request.method === 'browser_task_create') {
      if (tasks.length >= MAX_LIST_ITEMS)
        throw new RuntimeFailure('STORAGE_LIMIT');
      const created = createTask({
        id: parse(TaskIdSchema, crypto.randomUUID()),
        title: request.params.title,
        ...(request.params.description !== undefined
          ? { description: request.params.description }
          : {}),
        ...(request.params.plan !== undefined
          ? { plan: request.params.plan }
          : {}),
        ownerConnectionId: request.connectionId,
        at: Date.now(),
      });
      const task: TaskDto = {
        id: created.id,
        title: created.title,
        ...(created.description !== undefined
          ? { description: created.description }
          : {}),
        ...(created.plan !== undefined ? { plan: [...created.plan] } : {}),
        owner: { connectionId: request.connectionId, client },
        state: { status: 'CREATED' },
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      };
      tasks.push(task);
      await this.repository.saveTasks(tasks);
      await this.activity.record('TASK_CREATED', task.id).catch(() => {});
      return { task };
    }
    if (request.method === 'browser_task_list')
      return {
        tasks: tasks.filter(
          (task) => task.owner.connectionId === request.connectionId,
        ),
      };
    const index = tasks.findIndex((task) => task.id === request.params.taskId);
    const task = tasks[index];
    requireTaskOwner(task ? domain(task) : undefined, request.connectionId);
    if (!task) throw new RuntimeFailure('TASK_NOT_FOUND');
    const state = { tasks, session, live };
    switch (request.method) {
      case 'browser_task_pause':
        return {
          task: await this.changeTask(
            task.id,
            'pause',
            request.connectionId,
            state,
          ),
        };
      case 'browser_task_resume':
        return {
          task: await this.changeTask(
            task.id,
            'resume',
            request.connectionId,
            state,
            request.params,
          ),
        };
      case 'browser_task_complete':
        return {
          task: await this.changeTask(
            task.id,
            'complete',
            request.connectionId,
            state,
            request.params,
          ),
        };
      case 'browser_tab_focus':
      case 'browser_tab_close':
        await this.manageTab(
          task.id,
          request.params.tabId,
          request.method === 'browser_tab_focus' ? 'focus' : 'close',
          request.connectionId,
          state,
        );
        return {};
      case 'browser_task_set_next_step': {
        // Exactly the same lifecycle and ownership checks as opening another page.
        requireTaskOperation(domain(task), request.connectionId, 'open_tab');
        const nextStep = request.params.nextStep?.trim() ?? null;
        if ((task.nextStep ?? null) === nextStep) return { task };
        // Preserve updatedAt so intent alone does not reset the browser Idle timer.
        const updated = { ...task };
        if (nextStep === null) delete updated.nextStep;
        else updated.nextStep = nextStep;
        tasks[index] = updated;
        await this.repository.saveTasks(tasks);
        return { task: updated };
      }
      case 'browser_task_get':
        return { task };
      case 'browser_tab_list': {
        return {
          tabs: session.tabs
            .filter(
              (tab) => tab.taskId === task.id && tab.membership === 'attached',
            )
            .map((tab) => {
              const current = live.get(tab.tabId);
              return {
                taskId: task.id,
                tabId: tab.tabId,
                ...(current?.url ? { url: current.url } : {}),
                ...(current?.title ? { title: current.title } : {}),
              };
            }),
        };
      }
      case 'browser_tab_open': {
        requireTaskOperation(domain(task), request.connectionId, 'open_tab');
        if (session.tabs.length >= MAX_LIST_ITEMS)
          throw new RuntimeFailure('STORAGE_LIMIT', { taskId: task.id });
        const groupId = session.tabs.find(
          (tab) => tab.taskId === task.id && tab.membership === 'attached',
        )?.groupId;
        this.showProgress(
          request,
          signal,
          task.id,
          'opening',
          request.params.url,
        );
        const tab = await this.browser.open(
          request.params.url,
          task.owner.client.type,
          groupId,
          task.owner.connectionId,
        );
        const started = task.state.status === 'CREATED';
        try {
          if (signal.aborted) throw cancellationError(signal);
          if (session.tabs.some((member) => member.tabId === tab.tabId))
            throw new RuntimeFailure('TAB_NOT_OWNED');
          const membership = createTaskTab(
            domain(task),
            request.connectionId,
            tab.tabId,
            Math.max(Date.now(), task.updatedAt),
          );
          session.tabs.push({ ...membership, groupId: tab.groupId });
          await this.repository.saveSession(session);
          if (started) {
            tasks[index] = project(
              task,
              transitionTask(
                domain(task),
                request.connectionId,
                { type: 'start' },
                Math.max(Date.now(), task.updatedAt),
              ),
            );
            await this.repository.saveTasks(tasks);
          }
        } catch (error) {
          await this.browser.close(tab.tabId, tab.groupId);
          throw error;
        }
        // Trace writes occur after durable state commit so a trace failure never
        // closes an already-committed tab or leaves orphaned session rows.
        const openedOrigin = safeOrigin(request.params.url);
        const openedTitle = safePageTitle(tab.title, request.params.url);
        await this.activity
          .record('TAB_OPENED', task.id, tab.tabId, undefined, {
            ...(openedOrigin ? { origin: openedOrigin } : {}),
            ...(openedTitle ? { pageTitle: openedTitle } : {}),
          })
          .catch(() => {});
        if (started)
          await this.activity
            .record('TASK_STATUS_CHANGED', task.id, undefined, undefined, {
              status: 'RUNNING',
            })
            .catch(() => {});
        return {
          tab: { taskId: task.id, tabId: tab.tabId, url: request.params.url },
        };
      }
      case 'browser_webmcp_discover':
      case 'browser_webmcp_call': {
        return this.providers.prepare(
          request,
          task,
          state,
          signal,
          deadlineAt,
          (operation, tab) =>
            this.showProgress(
              request,
              signal,
              task.id,
              operation,
              tab.url,
              tab.tabId,
            ),
        );
      }
      default:
        return exhaustive(request);
    }
  }
}
function exhaustive(value: never): never {
  throw new Error(`Unhandled request ${String(value)}`);
}

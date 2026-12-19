import { matchesShape, matchesOutput } from './tool-shape.js';
import {
  REQUEST_TIMEOUT_MS,
  EXTENSION_RESPONSE_MARGIN_MS,
  PROVIDER_COMMIT_MARGIN_MS,
} from '@agent-tabset/protocol';
import { requireOwnedTab } from '@agent-tabset/domain';
import {
  parse,
  RuntimeFailure,
  safeError,
  TraceIdSchema,
  summarizeTraceArguments,
  toolRisk,
  ToolListResultSchema,
  canonicalJson,
  MAX_LIST_ITEMS,
} from '@agent-tabset/protocol';
import type {
  CallFailure,
  DiscoveryReason,
  ProviderIssue,
  ConnectionId,
  TaskId,
  RpcRequest,
  RuntimeTab,
  ToolDescriptor,
  TaskDto,
} from '@agent-tabset/protocol';
import type { RuntimeRepository, BrowserWorkspace } from './ports.js';
import type { WebMcpProvider } from './webmcp.js';
import { domain, safeOrigin, safePageTitle } from './task-projection.js';
import type { TaskActivity } from './task-activity.js';
import type { WorkspaceState } from './task-workspace.js';
import type { TaskWorkspace } from './task-workspace.js';

export function cancellationError(signal: AbortSignal): RuntimeFailure {
  return signal.reason instanceof RuntimeFailure
    ? signal.reason
    : new RuntimeFailure('REQUEST_CANCELLED');
}
export class DeferredProvider {
  constructor(
    readonly origin: string,
    readonly run: (foreground: boolean) => Promise<unknown>,
  ) {}
}

type ProviderRequest = Extract<
  RpcRequest,
  { method: 'browser_webmcp_discover' | 'browser_webmcp_call' }
>;

// Prepare under the Task queue, run page code outside it, then revalidate under
// the same queue before committing. A dispatched callback is never replayed.
export class ProviderTransactions {
  constructor(
    private readonly repository: RuntimeRepository,
    private readonly browser: BrowserWorkspace,
    private readonly webmcp: WebMcpProvider,
    private readonly activity: TaskActivity,
    private readonly workspace: TaskWorkspace,
    private readonly serial: <T>(action: () => Promise<T>) => Promise<T>,
  ) {}
  private async verifyProviderResult(
    taskId: TaskId,
    owner: ConnectionId,
    tab: RuntimeTab,
    signal: AbortSignal,
    tool?: ToolDescriptor,
    navigation = false,
  ) {
    if (signal.aborted) throw cancellationError(signal);
    const current = await this.workspace.reconcile();
    const task = current.tasks.find((item) => item.id === taskId);
    requireOwnedTab(
      task ? domain(task) : undefined,
      owner,
      current.session.tabs.find((item) => item.tabId === tab.tabId),
    );
    const actual = current.live.get(tab.tabId);
    if (
      !actual?.url ||
      (!navigation && actual.url !== tab.url) ||
      actual.groupId !== tab.groupId
    )
      throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
    if (!(await this.browser.hasPermission(tab.url ?? actual.url)))
      throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
    if (
      tool &&
      !navigation &&
      !current.session.tools.some(
        (item) =>
          item.id === tool.id && canonicalJson(item) === canonicalJson(tool),
      )
    )
      throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
    if (signal.aborted) throw cancellationError(signal);
    return current;
  }

  async prepare(
    request: ProviderRequest,
    task: TaskDto,
    state: WorkspaceState,
    signal: AbortSignal,
    deadlineAt: number,
    showProgress: (
      operation: 'discovering' | 'calling',
      tab: RuntimeTab,
    ) => void,
  ): Promise<DeferredProvider> {
    const { session, live } = state;
    const member = session.tabs.find(
      (tab) => tab.tabId === request.params.tabId,
    );
    requireOwnedTab(domain(task), request.connectionId, member);
    const tab = live.get(request.params.tabId);
    const discoveryStartedAt = Date.now();
    const discoveryFailure = async (error: unknown): Promise<never> => {
      if (request.method === 'browser_webmcp_discover') {
        const origin = safeOrigin(tab?.url);
        await this.activity
          .record(
            'TOOL_DISCOVERY_FAILED',
            task.id,
            request.params.tabId,
            undefined,
            {
              code: safeError(error).code,
              durationMs: Math.max(0, Date.now() - discoveryStartedAt),
              ...(origin ? { origin } : {}),
              ...(tab?.navigationPending ? { navigationPending: true } : {}),
            },
          )
          .catch(() => {});
      }
      throw error;
    };
    if (!tab?.url)
      return discoveryFailure(
        new RuntimeFailure(
          tab?.navigationPending ? 'WEBMCP_UNAVAILABLE' : 'UNSUPPORTED_URL',
        ),
      );
    if (!(await this.browser.hasPermission(tab.url)))
      return discoveryFailure(
        new RuntimeFailure('HOST_PERMISSION_REQUIRED', {
          taskId: task.id,
          tabId: tab.tabId,
          origin: new URL(tab.url).origin,
        }),
      );
    if (signal.aborted) throw cancellationError(signal);
    if (request.method === 'browser_webmcp_discover') {
      showProgress('discovering', tab);
      const origin = new URL(tab.url).origin;
      const discover = async () => {
        if (signal.aborted) throw cancellationError(signal);
        const issues: ProviderIssue[] = [];
        const discovered = await this.webmcp.discover(
          task.id,
          tab,
          signal,
          (issue) => issues.push(issue),
        );
        if (discovered.length > MAX_LIST_ITEMS)
          throw new RuntimeFailure('STORAGE_LIMIT', {
            taskId: task.id,
            tabId: tab.tabId,
          });
        // Empty discovery is a valid outcome, but the caller needs to know why.
        // Explanation never executes Adapter source; it checks configuration and
        // (for native) whether the page even exposes a context object.
        let reason: DiscoveryReason | undefined;
        if (discovered.length === 0) {
          try {
            reason =
              (await this.webmcp.explainEmpty?.(tab, signal)) ?? 'NO_TOOLS';
          } catch {
            if (signal.aborted) throw cancellationError(signal);
            reason = 'NO_TOOLS';
          }
        }
        const tools = parse(ToolListResultSchema, {
          tools: discovered,
          ...(reason ? { reason } : {}),
        }).tools;
        return this.serial(async () => {
          const latest = (
            await this.verifyProviderResult(
              task.id,
              request.connectionId,
              tab,
              signal,
            )
          ).session;
          if (
            tools.some(
              (tool) =>
                tool.taskId !== task.id ||
                tool.tabId !== tab.tabId ||
                tool.origin !== origin,
            )
          )
            throw new RuntimeFailure('WEBMCP_EXECUTION_FAILED');
          latest.tools = [
            ...latest.tools.filter((tool) => tool.tabId !== tab.tabId),
            ...tools,
          ];
          if (latest.tools.length > MAX_LIST_ITEMS)
            throw new RuntimeFailure('STORAGE_LIMIT', {
              taskId: task.id,
              tabId: tab.tabId,
            });
          await this.repository.saveSession(latest);
          const discoveredOrigin = safeOrigin(tab.url);
          const discoveredTitle = safePageTitle(tab.title, tab.url);
          await this.activity
            .record('TOOLS_DISCOVERED', task.id, tab.tabId, undefined, {
              ...(discoveredOrigin ? { origin: discoveredOrigin } : {}),
              ...(discoveredTitle ? { pageTitle: discoveredTitle } : {}),
              toolCount: tools.length,
              durationMs: Math.max(0, Date.now() - discoveryStartedAt),
              ...(reason ? { discoveryReason: reason } : {}),
            })
            .catch(() => {});
          return {
            tools,
            ...(reason ? { reason } : {}),
            ...(issues.length ? { issues } : {}),
          };
        });
      };
      return new DeferredProvider(origin, () =>
        discover().catch(discoveryFailure),
      );
    }

    const tool = session.tools.find(
      (tool) =>
        tool.id === request.params.toolId &&
        tool.taskId === task.id &&
        tool.tabId === tab.tabId,
    );
    if (!tool) throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
    if (!matchesShape(tool.inputSchema, request.params.arguments))
      throw new RuntimeFailure('INVALID_ARGUMENT');
    if (Date.now() >= deadlineAt - PROVIDER_COMMIT_MARGIN_MS)
      throw new RuntimeFailure('REQUEST_TIMEOUT');
    const startedAt = performance.now();
    const callId = parse(TraceIdSchema, crypto.randomUUID());
    const argEntries = summarizeTraceArguments(request.params.arguments);
    const callPageTitle = safePageTitle(tab.title, tab.url);
    const callDetails = {
      actor: 'agent' as const,
      connectionId: request.connectionId,
      risk: toolRisk(tool),
      callId,
      toolName: tool.name,
      origin: tool.origin,
      ...(callPageTitle ? { pageTitle: callPageTitle } : {}),
      ...(argEntries.length ? { argEntries } : {}),
    };
    const elapsed = () =>
      Math.max(0, Math.round(performance.now() - startedAt));
    showProgress('calling', tab);
    await this.activity.record(
      'TOOL_CALL_STARTED',
      task.id,
      tab.tabId,
      tool.id,
      callDetails,
    );
    return new DeferredProvider(new URL(tab.url).origin, async (foreground) => {
      const providerDeadline = new AbortController();
      const timer = setTimeout(
        () => providerDeadline.abort(new RuntimeFailure('REQUEST_TIMEOUT')),
        Math.max(
          0,
          Math.min(
            REQUEST_TIMEOUT_MS -
              EXTENSION_RESPONSE_MARGIN_MS -
              PROVIDER_COMMIT_MARGIN_MS,
            deadlineAt - Date.now() - PROVIDER_COMMIT_MARGIN_MS,
          ),
        ),
      );
      const providerSignal = AbortSignal.any([signal, providerDeadline.signal]);
      let dispatched = false;
      let stage: CallFailure['stage'] = 'activation';
      let exception: CallFailure['exception'];
      let tabActive: boolean | undefined;
      let outputMismatch = false;
      let opened: ReturnType<BrowserWorkspace['watchOpenedTab']> | undefined;
      try {
        if (Date.now() >= deadlineAt - PROVIDER_COMMIT_MARGIN_MS)
          throw new RuntimeFailure('REQUEST_TIMEOUT');
        if (providerSignal.aborted) throw cancellationError(providerSignal);
        tabActive = await this.browser.focus(
          tab.tabId,
          tab.groupId,
          callDetails.risk,
          foreground,
        );
        if (providerSignal.aborted) throw cancellationError(providerSignal);
        opened = this.browser.watchOpenedTab(tab);
        const providerStart = performance.now();
        stage = 'provider_check';
        dispatched = true;
        const result = await this.webmcp.execute(
          tab,
          tool,
          request.params.arguments,
          providerSignal,
          (current, kind) => {
            stage = current;
            exception = kind;
          },
        );
        if (providerSignal.aborted) throw cancellationError(providerSignal);
        clearTimeout(timer);
        stage = 'output';
        if (
          result.status === 'completed' &&
          !matchesOutput(tool, result.value)
        ) {
          outputMismatch = true;
          throw new RuntimeFailure('OUTCOME_UNKNOWN');
        }
        stage = 'recheck';
        const waitStart = performance.now();
        const providerMs = Math.round(waitStart - providerStart);
        // A read hint changes only the grace period, never access checks.
        // Keep the watcher through revalidation for late Chrome events.
        if (
          callDetails.risk !== 'READ' &&
          opened.next() === undefined &&
          deadlineAt - Date.now() > PROVIDER_COMMIT_MARGIN_MS + 100
        )
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        const tabWaitMs = Math.round(performance.now() - waitStart);
        return await this.serial(async () => {
          const verified = await this.verifyProviderResult(
            task.id,
            request.connectionId,
            tab,
            signal,
            tool,
            tool.source === 'native' &&
              result.status === 'navigation_triggered',
          );
          const openedTabId = opened?.next();
          // Following the tab is best effort. A failure here cannot undo
          // a page callback which already ran.
          const openedTab =
            openedTabId === undefined
              ? undefined
              : await this.workspace
                  .followOpenedTab(
                    task,
                    tab,
                    verified.session,
                    verified.live,
                    openedTabId,
                    signal,
                    foreground ? callDetails.risk : undefined,
                  )
                  .catch(() => undefined);
          await this.activity
            .record('TOOL_CALL_COMPLETED', task.id, tab.tabId, tool.id, {
              ...callDetails,
              durationMs: elapsed(),
              providerMs,
              tabWaitMs,
            })
            .catch(() => {});
          return { ...result, ...(openedTab ? { openedTab } : {}) };
        });
      } catch (cause) {
        const failure = providerSignal.aborted
          ? cancellationError(providerSignal)
          : cause;
        const error =
          dispatched &&
          [
            'INTERNAL_ERROR',
            'WEBMCP_EXECUTION_FAILED',
            'REQUEST_TIMEOUT',
            'REQUEST_CANCELLED',
          ].includes(safeError(failure).code)
            ? new RuntimeFailure('OUTCOME_UNKNOWN')
            : failure;
        await this.serial(() =>
          this.activity.record(
            'TOOL_CALL_FAILED',
            task.id,
            tab.tabId,
            tool.id,
            {
              ...callDetails,
              durationMs: elapsed(),
              code: safeError(error).code,
              failure: {
                stage,
                reason: outputMismatch
                  ? 'OUTPUT_SCHEMA_MISMATCH'
                  : safeError(failure).code,
                ...(exception ? { exception } : {}),
                ...(tabActive !== undefined ? { tabActive } : {}),
              },
            },
          ),
        ).catch(() => {});
        throw error;
      } finally {
        opened?.stop();
        clearTimeout(timer);
      }
    });
  }
}

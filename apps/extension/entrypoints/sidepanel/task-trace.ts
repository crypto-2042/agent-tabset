import { t } from '../../ui/i18n.js';
import type {
  AdapterRisk,
  AdapterView,
  ErrorCode,
  PanelSnapshot,
  TaskDto,
  TaskStateDto,
  ToolDescriptor,
  TraceArgEntry,
  TraceEvent,
} from '@agent-tabset/protocol';

export interface PageLabelInfo {
  tabId: number;
  pageIndex: number;
  tag: string;
  site?: string;
  title?: string;
}

export interface InvokedToolSummary {
  name: string;
  count: number;
  failedCount: number;
  origin?: string;
}

export interface ToolCallNode {
  kind: 'tool_call';
  id: string;
  callId?: string;
  tabId?: number;
  pageIndex?: number;
  pageTag?: string;
  origin?: string;
  site?: string;
  toolId?: string;
  toolName: string;
  risk?: AdapterRisk;
  args: TraceArgEntry[];
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  providerMs?: number;
  tabWaitMs?: number;
  status: 'running' | 'completed' | 'failed';
  errorCode?: ErrorCode;
  failure?: TraceEvent['failure'];
}

export interface PageChildDiscoveryNode {
  kind: 'tools_discovered';
  id: string;
  timestamp: number;
  toolCount?: number;
  code?: ErrorCode;
  reason?: TraceEvent['discoveryReason'];
  durationMs?: number;
  navigationPending?: true;
  attempts?: number;
}

export interface PageChildLifecycleNode {
  kind: 'tab_closed' | 'tab_detached';
  id: string;
  timestamp: number;
}

export type DebugPageChild =
  ToolCallNode | PageChildDiscoveryNode | PageChildLifecycleNode;

export interface DebugPageBranch {
  kind: 'page';
  id: string;
  tabId: number;
  pageIndex: number;
  pageTag: string;
  site?: string;
  title?: string;
  opened: boolean;
  timestamp: number;
  children: DebugPageChild[];
}

export interface DebugTaskEventNode {
  kind: 'task_event';
  id: string;
  timestamp: number;
  type: TraceEvent['type'];
  status?: TaskStateDto['status'];
  actor?: TraceEvent['actor'];
  adapterId?: string;
  adapterName?: string;
  code?: ErrorCode;
  durationMs?: number;
}

export type DebugTreeNode = DebugPageBranch | DebugTaskEventNode | ToolCallNode;

export type BasicStep =
  | {
      kind: 'open_page';
      id: string;
      timestamp: number;
      pageIndex: number;
      pageTag: string;
      site?: string;
      title?: string;
    }
  | {
      kind: 'tool_call';
      tabId?: number;
      id: string;
      timestamp: number;
      pageIndex?: number;
      pageTag?: string;
      site?: string;
      risk?: AdapterRisk;
      toolName: string;
      args: TraceArgEntry[];
      status: 'running' | 'completed' | 'failed';
      durationMs?: number;
      errorCode?: ErrorCode;
      failure?: TraceEvent['failure'];
    }
  | {
      kind: 'discovery';
      pageTag: string;
      durationMs?: number;
      id: string;
      timestamp: number;
      tabId: number;
      site?: string;
      navigationPending: boolean;
      toolCount?: number;
      code?: ErrorCode;
      reason?: TraceEvent['discoveryReason'];
    }
  | {
      kind: 'tab_state';
      id: string;
      timestamp: number;
      action: 'closed' | 'detached';
      pageIndex?: number;
      pageTag?: string;
      site?: string;
    }
  | {
      kind: 'task_state';
      id: string;
      timestamp: number;
      status: TaskStateDto['status'];
    };

export interface TaskTraceSummary {
  pagesUsedCount: number;
  pagesByTabId: Map<number, PageLabelInfo>;
  invokedTools: InvokedToolSummary[];
  invokedToolCount: number;
  totalCallCount: number;
  totalToolDurationMs: number;
  hasToolDuration: boolean;
  taskDurationMs: number;
  steps: BasicStep[];
  tree: DebugTreeNode[];
}

export function hostOf(urlOrOrigin: string | undefined): string {
  if (!urlOrOrigin) return '';
  try {
    return new URL(urlOrOrigin).host;
  } catch {
    return urlOrOrigin;
  }
}

function cleanPageTitle(
  title: string | undefined,
  site: string | undefined,
): string | undefined {
  if (!title) return undefined;
  const compact = title.replace(/\s+/g, ' ').trim();
  if (!compact || /^https?:\/\//i.test(compact)) return undefined;
  if (compact.toLowerCase() === site?.toLowerCase()) return undefined;
  return compact;
}

function adapterHost(adapter: AdapterView | undefined): string | undefined {
  const manifest = adapter?.manifest;
  if (!manifest) return undefined;
  return (
    hostOf(
      manifest.schemaVersion !== 1 ? manifest.origin : manifest.matches[0],
    ) || undefined
  );
}

function adapterFromToolId(
  toolId: string | undefined,
  adaptersByRevision: Map<string, AdapterView>,
): AdapterView | undefined {
  if (!toolId?.startsWith('adapter:')) return undefined;
  const revision = toolId.split(':')[1];
  return revision ? adaptersByRevision.get(revision) : undefined;
}

function resolveToolName(
  explicitName: string | undefined,
  descriptorName: string | undefined,
  toolId: string | undefined,
  adaptersByRevision: Map<string, AdapterView>,
): string {
  if (explicitName?.trim()) return explicitName.trim();
  if (descriptorName?.trim()) return descriptorName.trim();
  const adapter = adapterFromToolId(toolId, adaptersByRevision);
  if (adapter) {
    if (adapter.manifest.tools.length === 1) {
      const single = adapter.manifest.tools[0]?.name;
      if (single) return single;
    }
    return `${adapter.manifest.name} tool`;
  }
  if (toolId?.startsWith('adapter:')) return t('Adapter tool');
  if (toolId?.startsWith('native:')) return t('Page tool');
  return t('Tool call');
}

function isFallbackToolName(name: string): boolean {
  return (
    name === t('Adapter tool') ||
    name === t('Page tool') ||
    name === t('Tool call') ||
    name.endsWith(' tool')
  );
}

export function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe} ms`;
  if (safe < 60_000) {
    return safe < 10_000
      ? `${(Math.round(safe / 100) / 10).toFixed(1)}s`
      : `${Math.round(safe / 1000)}s`;
  }
  const totalSeconds = Math.round(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60)
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function formatArgEntries(args: TraceArgEntry[]): string {
  return args.map((entry) => `${entry.key}: ${entry.value}`).join(', ');
}

type TimelineItem =
  { kind: 'event'; event: TraceEvent } | { kind: 'call'; call: ToolCallNode };

export function buildTaskTrace(input: {
  task?: TaskDto | undefined;
  events: TraceEvent[];
  tabs?: PanelSnapshot['tabs'] | undefined;
  tabDetails?: Map<number, PanelSnapshot['tabDetails'][number]> | undefined;
  tools?: ToolDescriptor[] | undefined;
  adapters?: PanelSnapshot['adapters'] | undefined;
  now?: number | undefined;
}): TaskTraceSummary {
  const tabDetails =
    input.tabDetails ?? new Map<number, PanelSnapshot['tabDetails'][number]>();
  const toolsById = new Map<string, ToolDescriptor>();
  for (const tool of input.tools ?? []) toolsById.set(tool.id, tool);
  const adapterNames = new Map<string, string>();
  const adaptersByRevision = new Map<string, AdapterView>();
  for (const adapter of input.adapters ?? []) {
    adapterNames.set(adapter.manifest.id, adapter.manifest.name);
    adaptersByRevision.set(adapter.revision, adapter);
  }

  // Preserve chronological order stably.
  const chronological = input.events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.timestamp - b.event.timestamp || a.index - b.index)
    .map((entry) => entry.event);

  // Pre-scan all tabs, discovered tools, and chronological events to assign
  // sequential per-task Page tags (Page 1, Page 2, ...) and backfill the best
  // known site + title onto every step and branch for that tab.
  const pagesByTabId = new Map<number, PageLabelInfo>();
  const ensurePage = (tabId: number): PageLabelInfo => {
    const existing = pagesByTabId.get(tabId);
    if (existing) return existing;
    const pageIndex = pagesByTabId.size + 1;
    const info: PageLabelInfo = {
      tabId,
      pageIndex,
      tag: `${t('Page')} ${pageIndex}`,
    };
    pagesByTabId.set(tabId, info);
    return info;
  };
  const updatePage = (
    tabId: number,
    siteCandidate: string | undefined,
    titleCandidate: string | undefined,
  ): PageLabelInfo => {
    const info = ensurePage(tabId);
    if (siteCandidate && !info.site) info.site = siteCandidate;
    const cleanedTitle = cleanPageTitle(
      titleCandidate,
      info.site ?? siteCandidate,
    );
    if (cleanedTitle && !info.title) info.title = cleanedTitle;
    return info;
  };

  for (const event of chronological) {
    if (event.tabId === undefined) continue;
    const detail = tabDetails.get(event.tabId);
    const descriptor = event.toolId ? toolsById.get(event.toolId) : undefined;
    const adapter = adapterFromToolId(event.toolId, adaptersByRevision);
    const site =
      hostOf(event.origin) ||
      hostOf(descriptor?.origin) ||
      hostOf(detail?.url) ||
      adapterHost(adapter);
    updatePage(event.tabId, site, detail?.title ?? event.pageTitle);
  }
  for (const member of input.tabs ?? []) {
    const detail = tabDetails.get(member.tabId);
    updatePage(member.tabId, hostOf(detail?.url) || undefined, detail?.title);
  }
  for (const tool of input.tools ?? []) {
    const detail = tabDetails.get(tool.tabId);
    updatePage(
      tool.tabId,
      hostOf(tool.origin) || hostOf(detail?.url) || undefined,
      detail?.title,
    );
  }

  const resolveSite = (
    origin: string | undefined,
    tabId: number | undefined,
    toolId?: string,
  ): string | undefined => {
    const explicit = hostOf(origin);
    if (explicit) {
      if (tabId !== undefined) updatePage(tabId, explicit, undefined);
      return explicit;
    }
    if (toolId) {
      const descriptor = toolsById.get(toolId);
      const fromTool = hostOf(descriptor?.origin);
      if (fromTool) {
        if (tabId !== undefined) updatePage(tabId, fromTool, undefined);
        return fromTool;
      }
      const adapter = adapterFromToolId(toolId, adaptersByRevision);
      const fromAdapter = adapterHost(adapter);
      if (fromAdapter) {
        if (tabId !== undefined) updatePage(tabId, fromAdapter, undefined);
        return fromAdapter;
      }
    }
    if (tabId !== undefined) return pagesByTabId.get(tabId)?.site;
    return undefined;
  };

  // Pass 1: merge TOOL_CALL_STARTED with TOOL_CALL_COMPLETED / TOOL_CALL_FAILED
  // into a single call node, preserving call start position on the timeline.
  const timeline: TimelineItem[] = [];
  const openByCallId = new Map<string, ToolCallNode>();
  const openByFallback = new Map<string, ToolCallNode[]>();
  const allCalls: ToolCallNode[] = [];

  const fallbackKey = (tabId: number | undefined, toolId: string | undefined) =>
    `${tabId ?? ''}:${toolId ?? ''}`;

  for (const event of chronological) {
    if (event.type === 'TOOL_CALL_STARTED') {
      const descriptor = event.toolId ? toolsById.get(event.toolId) : undefined;
      const site = resolveSite(event.origin, event.tabId, event.toolId);
      const page =
        event.tabId !== undefined ? ensurePage(event.tabId) : undefined;
      const node: ToolCallNode = {
        kind: 'tool_call',
        id: event.callId ?? event.id,
        ...(event.callId ? { callId: event.callId } : {}),
        ...(event.tabId !== undefined ? { tabId: event.tabId } : {}),
        ...(page ? { pageIndex: page.pageIndex, pageTag: page.tag } : {}),
        ...(event.origin
          ? { origin: event.origin }
          : descriptor?.origin
            ? { origin: descriptor.origin }
            : {}),
        ...(site ? { site } : {}),
        ...(event.toolId ? { toolId: event.toolId } : {}),
        toolName: resolveToolName(
          event.toolName,
          descriptor?.name,
          event.toolId,
          adaptersByRevision,
        ),
        ...(event.risk ? { risk: event.risk } : {}),
        args: event.argEntries ?? [],
        startedAt: event.timestamp,
        status: 'running',
      };
      allCalls.push(node);
      timeline.push({ kind: 'call', call: node });
      if (event.callId) openByCallId.set(event.callId, node);
      const key = fallbackKey(event.tabId, event.toolId);
      const queue = openByFallback.get(key);
      if (queue) queue.push(node);
      else openByFallback.set(key, [node]);
      continue;
    }

    if (
      event.type === 'TOOL_CALL_COMPLETED' ||
      event.type === 'TOOL_CALL_FAILED'
    ) {
      let target: ToolCallNode | undefined;
      if (event.callId) {
        target = openByCallId.get(event.callId);
        if (target) openByCallId.delete(event.callId);
      }
      const key = fallbackKey(event.tabId, event.toolId);
      const queue = openByFallback.get(key);
      if (!target && queue?.length) {
        target = queue.shift();
      } else if (target && queue?.length) {
        const idx = queue.indexOf(target);
        if (idx >= 0) queue.splice(idx, 1);
      }

      const terminalStatus =
        event.type === 'TOOL_CALL_COMPLETED' ? 'completed' : 'failed';
      const descriptor = event.toolId ? toolsById.get(event.toolId) : undefined;
      const site = resolveSite(event.origin, event.tabId, event.toolId);
      const resolvedName = resolveToolName(
        event.toolName,
        descriptor?.name,
        event.toolId,
        adaptersByRevision,
      );

      if (target) {
        target.status = terminalStatus;
        target.endedAt = event.timestamp;
        target.durationMs =
          event.durationMs ?? Math.max(0, event.timestamp - target.startedAt);
        if (event.providerMs !== undefined)
          target.providerMs = event.providerMs;
        if (event.tabWaitMs !== undefined) target.tabWaitMs = event.tabWaitMs;
        if (event.code) target.errorCode = event.code;
        if (event.failure) target.failure = event.failure;
        if (!target.site && site) target.site = site;
        const resolvedOrigin = event.origin ?? descriptor?.origin;
        if (!target.origin && resolvedOrigin) target.origin = resolvedOrigin;
        if (
          isFallbackToolName(target.toolName) &&
          !isFallbackToolName(resolvedName)
        )
          target.toolName = resolvedName;
        if (!target.args.length && event.argEntries?.length)
          target.args = event.argEntries;
        if (!target.risk && event.risk) target.risk = event.risk;
      } else {
        const page =
          event.tabId !== undefined ? ensurePage(event.tabId) : undefined;
        const node: ToolCallNode = {
          kind: 'tool_call',
          id: event.callId ?? event.id,
          ...(event.callId ? { callId: event.callId } : {}),
          ...(event.tabId !== undefined ? { tabId: event.tabId } : {}),
          ...(page ? { pageIndex: page.pageIndex, pageTag: page.tag } : {}),
          ...(event.origin
            ? { origin: event.origin }
            : descriptor?.origin
              ? { origin: descriptor.origin }
              : {}),
          ...(site ? { site } : {}),
          ...(event.toolId ? { toolId: event.toolId } : {}),
          toolName: resolvedName,
          ...(event.risk ? { risk: event.risk } : {}),
          args: event.argEntries ?? [],
          startedAt: event.timestamp,
          endedAt: event.timestamp,
          ...(event.providerMs !== undefined
            ? { providerMs: event.providerMs }
            : {}),
          ...(event.tabWaitMs !== undefined
            ? { tabWaitMs: event.tabWaitMs }
            : {}),
          ...(event.durationMs !== undefined
            ? { durationMs: event.durationMs }
            : {}),
          status: terminalStatus,
          ...(event.code ? { errorCode: event.code } : {}),
          ...(event.failure ? { failure: event.failure } : {}),
        };
        allCalls.push(node);
        timeline.push({ kind: 'call', call: node });
      }
      continue;
    }

    timeline.push({ kind: 'event', event });
  }

  // Pass 2: build Debug call-chain tree + Basic human-readable steps.
  const tree: DebugTreeNode[] = [];
  const steps: BasicStep[] = [];
  let activeBranch: DebugPageBranch | undefined;
  let openedPageCount = 0;

  const ensureBranch = (
    tabId: number,
    timestamp: number,
    site: string | undefined,
    opened: boolean,
    id: string,
  ): DebugPageBranch => {
    const page = updatePage(tabId, site, undefined);
    const resolvedSite = site ?? page.site;
    const title = page.title;
    if (!opened && activeBranch?.tabId === tabId) {
      if (!activeBranch.site && resolvedSite) activeBranch.site = resolvedSite;
      if (!activeBranch.title && title) activeBranch.title = title;
      return activeBranch;
    }
    const branch: DebugPageBranch = {
      kind: 'page',
      id,
      tabId,
      pageIndex: page.pageIndex,
      pageTag: page.tag,
      ...(resolvedSite ? { site: resolvedSite } : {}),
      ...(title ? { title } : {}),
      opened,
      timestamp,
      children: [],
    };
    tree.push(branch);
    activeBranch = branch;
    return branch;
  };

  for (const item of timeline) {
    if (item.kind === 'call') {
      const call = item.call;
      if (call.tabId !== undefined) {
        const branch = ensureBranch(
          call.tabId,
          call.startedAt,
          call.site,
          false,
          `branch-${call.id}`,
        );
        branch.children.push(call);
      } else {
        activeBranch = undefined;
        tree.push(call);
      }
      steps.push({
        kind: 'tool_call',
        id: call.id,
        ...(call.tabId !== undefined ? { tabId: call.tabId } : {}),
        timestamp: call.endedAt ?? call.startedAt,
        ...(call.pageIndex !== undefined ? { pageIndex: call.pageIndex } : {}),
        ...(call.pageTag ? { pageTag: call.pageTag } : {}),
        ...(call.site ? { site: call.site } : {}),
        toolName: call.toolName,
        ...(call.risk ? { risk: call.risk } : {}),
        args: call.args,
        status: call.status,
        ...(call.durationMs !== undefined
          ? { durationMs: call.durationMs }
          : {}),
        ...(call.errorCode ? { errorCode: call.errorCode } : {}),
        ...(call.failure ? { failure: call.failure } : {}),
      });
      continue;
    }

    const event = item.event;
    if (event.type === 'TAB_OPENED' && event.tabId !== undefined) {
      const site = resolveSite(event.origin, event.tabId);
      const branch = ensureBranch(
        event.tabId,
        event.timestamp,
        site,
        true,
        event.id,
      );
      steps.push({
        kind: 'open_page',
        id: event.id,
        timestamp: event.timestamp,
        pageIndex: branch.pageIndex,
        pageTag: branch.pageTag,
        ...(branch.site ? { site: branch.site } : {}),
        ...(branch.title ? { title: branch.title } : {}),
      });
      openedPageCount++;
      continue;
    }

    if (
      (event.type === 'TOOLS_DISCOVERED' ||
        event.type === 'TOOL_DISCOVERY_FAILED') &&
      event.tabId !== undefined
    ) {
      const site = resolveSite(event.origin, event.tabId);
      const branch = ensureBranch(
        event.tabId,
        event.timestamp,
        site,
        false,
        `branch-${event.id}`,
      );
      const discovery: BasicStep = {
        kind: 'discovery',
        pageTag: branch.pageTag,
        ...(event.durationMs !== undefined
          ? { durationMs: event.durationMs }
          : {}),
        id: event.id,
        timestamp: event.timestamp,
        tabId: event.tabId,
        ...(site ? { site } : {}),
        navigationPending: event.navigationPending === true,
        ...(event.toolCount !== undefined
          ? { toolCount: event.toolCount }
          : {}),
        ...(event.code ? { code: event.code } : {}),
        ...(event.discoveryReason ? { reason: event.discoveryReason } : {}),
      };
      const previousStep = steps.at(-1);
      if (
        previousStep?.kind === 'discovery' &&
        previousStep.tabId === event.tabId &&
        (previousStep.navigationPending ||
          (!event.code &&
            !previousStep.code &&
            !event.navigationPending &&
            previousStep.toolCount === event.toolCount &&
            previousStep.reason === event.discoveryReason &&
            previousStep.site === site))
      )
        steps.pop();
      steps.push(discovery);
      const previous = branch.children.at(-1);
      if (
        event.navigationPending &&
        previous?.kind === 'tools_discovered' &&
        previous.navigationPending
      ) {
        previous.attempts = (previous.attempts ?? 1) + 1;
        previous.timestamp = event.timestamp;
        if (event.durationMs !== undefined)
          previous.durationMs = event.durationMs;
        continue;
      }
      branch.children.push({
        kind: 'tools_discovered',
        id: event.id,
        timestamp: event.timestamp,
        ...(event.code ? { code: event.code } : {}),
        ...(event.discoveryReason ? { reason: event.discoveryReason } : {}),
        ...(event.navigationPending ? { navigationPending: true } : {}),
        ...(event.durationMs !== undefined
          ? { durationMs: event.durationMs }
          : {}),
        ...(event.toolCount !== undefined
          ? { toolCount: event.toolCount }
          : {}),
      });
      continue;
    }

    if (
      (event.type === 'TAB_CLOSED' || event.type === 'TAB_DETACHED') &&
      event.tabId !== undefined
    ) {
      const site = resolveSite(event.origin, event.tabId);
      const branch = ensureBranch(
        event.tabId,
        event.timestamp,
        site,
        false,
        `branch-${event.id}`,
      );
      branch.children.push({
        kind: event.type === 'TAB_CLOSED' ? 'tab_closed' : 'tab_detached',
        id: event.id,
        timestamp: event.timestamp,
      });
      steps.push({
        kind: 'tab_state',
        id: event.id,
        timestamp: event.timestamp,
        action: event.type === 'TAB_CLOSED' ? 'closed' : 'detached',
        pageIndex: branch.pageIndex,
        pageTag: branch.pageTag,
        ...(branch.site ? { site: branch.site } : {}),
      });
      continue;
    }

    // Opening the first tab automatically transitions CREATED -> RUNNING right
    // after TAB_OPENED. Skip that redundant status node so discovery and calls
    // stay nested directly under the opened page branch.
    const isInitialAutoStart =
      event.type === 'TASK_STATUS_CHANGED' &&
      event.status === 'RUNNING' &&
      openedPageCount === 1 &&
      activeBranch?.opened === true &&
      activeBranch.children.length === 0;
    if (isInitialAutoStart) continue;

    activeBranch = undefined;
    tree.push({
      kind: 'task_event',
      id: event.id,
      timestamp: event.timestamp,
      type: event.type,
      ...(event.status ? { status: event.status } : {}),
      ...(event.actor ? { actor: event.actor } : {}),
      ...(event.adapterId
        ? {
            adapterId: event.adapterId,
            adapterName: adapterNames.get(event.adapterId) ?? event.adapterId,
          }
        : {}),
      ...(event.code ? { code: event.code } : {}),
      ...(event.durationMs !== undefined
        ? { durationMs: event.durationMs }
        : {}),
    });

    if (
      event.type === 'TASK_STATUS_CHANGED' &&
      event.status &&
      event.status !== 'CREATED' &&
      !(event.status === 'RUNNING' && steps.length <= 1)
    ) {
      steps.push({
        kind: 'task_state',
        id: event.id,
        timestamp: event.timestamp,
        status: event.status,
      });
    }
  }

  // Fallback basic steps when a task has tabs in session state but no trace events loaded.
  if (steps.length === 0 && input.tabs?.length) {
    input.tabs.forEach((member) => {
      const page = ensurePage(member.tabId);
      steps.push({
        kind: 'open_page',
        id: `tab-${member.tabId}`,
        timestamp: member.attachedAt,
        pageIndex: page.pageIndex,
        pageTag: page.tag,
        ...(page.site ? { site: page.site } : {}),
        ...(page.title ? { title: page.title } : {}),
      });
    });
  }

  // Aggregate unique invoked tools (preserving first-call order).
  const invokedByName = new Map<string, InvokedToolSummary>();
  let totalToolDurationMs = 0;
  let hasToolDuration = false;
  for (const call of allCalls) {
    const existing = invokedByName.get(call.toolName);
    if (existing) {
      existing.count += 1;
      if (call.status === 'failed') existing.failedCount += 1;
      if (!existing.origin && call.origin) existing.origin = call.origin;
    } else {
      invokedByName.set(call.toolName, {
        name: call.toolName,
        count: 1,
        failedCount: call.status === 'failed' ? 1 : 0,
        ...(call.origin ? { origin: call.origin } : {}),
      });
    }
    if (call.durationMs !== undefined) {
      totalToolDurationMs += call.durationMs;
      hasToolDuration = true;
    }
  }
  const invokedTools = [...invokedByName.values()];

  const latestEventTime =
    chronological.length > 0
      ? (chronological[chronological.length - 1]?.timestamp ?? 0)
      : 0;
  const createdAt = input.task?.createdAt ?? chronological[0]?.timestamp ?? 0;
  const endReference =
    input.task?.state.status === 'COMPLETED' ||
    input.task?.state.status === 'FAILED'
      ? Math.max(input.task.updatedAt, latestEventTime)
      : Math.max(input.task?.updatedAt ?? 0, latestEventTime, input.now ?? 0);
  const taskDurationMs =
    createdAt > 0 && endReference >= createdAt ? endReference - createdAt : 0;

  return {
    pagesUsedCount: pagesByTabId.size,
    pagesByTabId,
    invokedTools,
    invokedToolCount: invokedTools.length,
    totalCallCount: allCalls.length,
    totalToolDurationMs,
    hasToolDuration,
    taskDurationMs,
    steps,
    tree,
  };
}

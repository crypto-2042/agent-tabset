import { countLabel, language, t } from '../../ui/i18n.js';
import { useMemo, useState } from 'preact/hooks';
import { MAX_TRACE_EVENTS, protocolError } from '@agent-tabset/protocol';
import type {
  CallFailure,
  PanelSnapshot,
  TaskDto,
  TraceEvent,
} from '@agent-tabset/protocol';
import {
  buildTaskTrace,
  formatDuration,
  type DebugPageBranch,
  type DebugPageChild,
  type DebugTaskEventNode,
  type DebugTreeNode,
  type PageChildDiscoveryNode,
  type ToolCallNode,
} from './task-trace.js';

function shortTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(language, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function taskStatusLabel(status: DebugTaskEventNode['status']): string {
  switch (status) {
    case 'CREATED':
      return t('Task created');
    case 'RUNNING':
      return t('Task running');
    case 'PAUSED':
      return t('Task paused');
    case 'COMPLETED':
      return t('Task completed');
    case 'FAILED':
      return t('Task failed');
    case undefined:
      return t('Task status changed');
  }
}

function taskEventLabel(node: DebugTaskEventNode): string {
  switch (node.type) {
    case 'TASK_CREATED':
      return t('Task created');
    case 'TASK_STATUS_CHANGED':
      return taskStatusLabel(node.status);
    case 'ADAPTER_INSTALLED':
      return `${t('Adapter installed')}${node.adapterName ? ` · ${node.adapterName}` : ''}`;
    case 'ADAPTER_UPDATED':
      return `${t('Adapter updated')}${node.adapterName ? ` · ${node.adapterName}` : ''}`;
    case 'ADAPTER_ENABLED':
      return `${t('Adapter enabled')}${node.adapterName ? ` · ${node.adapterName}` : ''}`;
    case 'ADAPTER_DISABLED':
      return `${t('Adapter disabled')}${node.adapterName ? ` · ${node.adapterName}` : ''}`;
    case 'ADAPTER_REMOVED':
      return `${t('Adapter removed')}${node.adapterName ? ` · ${node.adapterName}` : ''}`;
    case 'TRANSPORT_CONNECTED':
      return t('Gateway connected');
    case 'TRANSPORT_ERROR':
      return t('Gateway error');
    case 'TAB_OPENED':
    case 'TAB_CLOSED':
    case 'TAB_DETACHED':
    case 'TOOLS_DISCOVERED':
    case 'TOOL_DISCOVERY_FAILED':
    case 'TOOL_CALL_STARTED':
    case 'TOOL_CALL_COMPLETED':
    case 'TOOL_CALL_FAILED':
      return node.type.replaceAll('_', ' ').toLowerCase();
  }
}

const stages: Record<CallFailure['stage'], Parameters<typeof t>[0]> = {
  activation: 'Selecting tab',
  provider_check: 'Provider checks',
  script: 'Script injection or execution',
  adapter_init: 'Adapter initialization',
  native_lookup: 'Native tool lookup',
  callback: 'Tool callback',
  decode: 'Result decoding',
  output: 'Output validation',
  recheck: 'Post-call checks',
};

export function FailureDetails({ failure }: { failure: CallFailure }) {
  return (
    <dl class="call-failure">
      <dt>{t('Failure stage')}</dt>
      <dd>{t(stages[failure.stage])}</dd>
      <dt>{t('Original error')}</dt>
      <dd>
        <code>{failure.reason}</code>
        {failure.exception && ` · ${failure.exception}`}
      </dd>
      <dt>{t('Tab at call time')}</dt>
      <dd>
        {failure.tabActive === undefined
          ? t('Unknown')
          : failure.tabActive
            ? t('Active tab')
            : t('Background tab')}
      </dd>
    </dl>
  );
}

function CallTreeLeaf({ node }: { node: ToolCallNode }) {
  const statusText =
    node.status === 'running'
      ? 'running'
      : node.status === 'failed'
        ? 'failed'
        : 'completed';
  return (
    <li class="tree-node tree-call" data-status={node.status}>
      <div class="tree-row">
        <code class="tree-tool-name">{node.toolName}</code>
        <span class={`tree-status tree-status-${node.status}`}>
          {statusText}
        </span>
        {node.durationMs !== undefined && (
          <span class="tree-meta">{formatDuration(node.durationMs)}</span>
        )}
        {node.providerMs !== undefined && node.tabWaitMs !== undefined && (
          <span class="tree-meta">
            {t('Provider')} {formatDuration(node.providerMs)} {t('· Tab wait')}{' '}
            {formatDuration(node.tabWaitMs)}
          </span>
        )}
        {node.risk && <span class="tree-meta">{node.risk}</span>}
        <time
          class="tree-time"
          dateTime={new Date(node.startedAt).toISOString()}
        >
          {shortTime(node.startedAt)}
        </time>
      </div>
      {node.args.length > 0 && (
        <ul class="tree-args" aria-label={t('Arguments')}>
          {node.args.map((entry, index) => (
            <li key={`${entry.key}-${index}`}>
              <span class="tree-arg-key">{entry.key}</span>
              <span class="tree-arg-sep">: </span>
              <span class="tree-arg-value">{entry.value}</span>
            </li>
          ))}
        </ul>
      )}
      {node.status === 'failed' && node.failure && (
        <FailureDetails failure={node.failure} />
      )}
      {node.errorCode && (
        <p class="tree-error">
          {node.errorCode} · {protocolError(node.errorCode).message}
        </p>
      )}
    </li>
  );
}

function PageChildLeaf({ child }: { child: DebugPageChild }) {
  if (child.kind === 'tool_call') return <CallTreeLeaf node={child} />;
  if (child.kind === 'tools_discovered') {
    return (
      <li class="tree-node tree-muted">
        <div class="tree-row">
          <span>
            {discoveryLabel(child)}
            {child.attempts ? ` · ${child.attempts} ${t('checks')}` : ''}
          </span>
          {child.durationMs !== undefined && (
            <span class="tree-meta">{formatDuration(child.durationMs)}</span>
          )}
          <time
            class="tree-time"
            dateTime={new Date(child.timestamp).toISOString()}
          >
            {shortTime(child.timestamp)}
          </time>
        </div>
      </li>
    );
  }
  return (
    <li class="tree-node tree-muted">
      <div class="tree-row">
        <span>
          {child.kind === 'tab_closed' ? t('Tab closed') : t('Tab detached')}
        </span>
        <time
          class="tree-time"
          dateTime={new Date(child.timestamp).toISOString()}
        >
          {shortTime(child.timestamp)}
        </time>
      </div>
    </li>
  );
}

function discoveryLabel(node: PageChildDiscoveryNode): string {
  if (node.navigationPending) return t('Waiting for page navigation');
  if (node.code === 'HOST_PERMISSION_REQUIRED')
    return `${t('Site access required')} · HOST_PERMISSION_REQUIRED`;
  if (node.code) return `${t('Discovery failed')} · ${node.code}`;
  if (node.reason) return `${t('No tools')} · ${node.reason}`;
  if (node.toolCount === undefined) return t('Discovered tools');
  return `${t('Discovered')} ${countLabel(node.toolCount, 'tool')}`;
}

function PageBranch({ branch }: { branch: DebugPageBranch }) {
  const detail =
    branch.site && branch.title
      ? `${branch.site} · ${branch.title}`
      : (branch.site ?? branch.title);
  return (
    <li class="tree-node tree-branch">
      <div class="tree-row">
        <span class="tree-page-tag">{branch.pageTag}</span>
        {detail && (
          <strong class="tree-branch-label">
            {branch.opened ? `${t('Opened')} ${detail}` : detail}
          </strong>
        )}
        {!detail && branch.opened && (
          <strong class="tree-branch-label">{t('Opened')}</strong>
        )}
        <time
          class="tree-time"
          dateTime={new Date(branch.timestamp).toISOString()}
        >
          {shortTime(branch.timestamp)}
        </time>
      </div>
      {branch.children.length > 0 && (
        <ol class="activity-tree activity-tree-children">
          {branch.children.map((child) => (
            <PageChildLeaf key={child.id} child={child} />
          ))}
        </ol>
      )}
    </li>
  );
}

function TreeNodeView({ node }: { node: DebugTreeNode }) {
  if (node.kind === 'page') return <PageBranch branch={node} />;
  if (node.kind === 'tool_call') return <CallTreeLeaf node={node} />;
  return (
    <li class="tree-node tree-milestone">
      <div class="tree-row">
        <span>{taskEventLabel(node)}</span>
        {node.durationMs !== undefined && (
          <span class="tree-meta">{formatDuration(node.durationMs)}</span>
        )}
        {node.code && <span class="tree-meta">{node.code}</span>}
        <time
          class="tree-time"
          dateTime={new Date(node.timestamp).toISOString()}
        >
          {shortTime(node.timestamp)}
        </time>
      </div>
      {node.code && (
        <p class="tree-error">{protocolError(node.code).message}</p>
      )}
    </li>
  );
}

function EventLog({ events }: { events: TraceEvent[] }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const needle = query.trim().toLowerCase();
  const rows = open
    ? events
        .slice()
        .reverse()
        .flatMap((event) => {
          if (
            errorsOnly &&
            !event.code &&
            !event.type.endsWith('_FAILED') &&
            event.status !== 'FAILED'
          )
            return [];
          // Keep the shareable log limited to correlation, outcome and timing fields.
          const line = JSON.stringify({
            type: event.type,
            time: new Date(event.timestamp).toISOString(),
            status: event.status,
            code: event.code,
            reason: event.discoveryReason,
            tabId: event.tabId,
            callId: event.callId,
            toolName: event.toolName,
            toolCount: event.toolCount,
            adapterId: event.adapterId,
            durationMs: event.durationMs,
            providerMs: event.providerMs,
            tabWaitMs: event.tabWaitMs,
            id: event.id,
          });
          return line.toLowerCase().includes(needle) ? [line] : [];
        })
    : [];
  return (
    <div class="event-log">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t('Event log')} · {events.length}
      </button>
      {open && (
        <>
          <input
            type="search"
            aria-label={t('Filter events')}
            placeholder={t('Tool, error code or ID')}
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={errorsOnly}
              onChange={(e) => setErrorsOnly(e.currentTarget.checked)}
            />
            {t('Errors only')} · {rows.length}/{events.length}
          </label>
          {rows.length ? (
            <textarea
              readOnly
              spellcheck={false}
              aria-label={t('Filtered events')}
              value={rows.join('\n')}
            />
          ) : (
            <p>{t('No matching events')}</p>
          )}
        </>
      )}
    </div>
  );
}

export function Activity({
  events,
  total,
  snapshot,
  task,
  taskScoped = false,
  loadMore,
  loading = false,
  error,
}: {
  events: TraceEvent[];
  total: number;
  snapshot?: PanelSnapshot | undefined;
  task?: TaskDto | undefined;
  taskScoped?: boolean;
  loadMore?: (() => void) | undefined;
  loading?: boolean;
  error?: string;
}) {
  const tabDetails = useMemo(
    () =>
      new Map(
        (snapshot?.tabDetails ?? []).map((detail) => [detail.tabId, detail]),
      ),
    [snapshot?.tabDetails],
  );

  // Task-scoped view renders one flat-rooted call-chain tree without repeating
  // the task name. Global Activity tab groups events by task (newest group first)
  // while keeping system/runtime events in their own group.
  const scopedTree = useMemo(() => {
    if (!taskScoped) return undefined;
    return buildTaskTrace({
      task,
      events,
      tabDetails,
      tools: snapshot?.tools,
      adapters: snapshot?.adapters,
    }).tree;
  }, [
    taskScoped,
    task,
    events,
    tabDetails,
    snapshot?.tools,
    snapshot?.adapters,
    language,
  ]);

  const branches = scopedTree?.filter((node) => node.kind === 'page') ?? [];
  const pages = new Map(branches.map((branch) => [branch.tabId, branch]));
  const discoveries = new Map<number, PageChildDiscoveryNode>();
  for (const branch of branches) {
    for (const child of branch.children) {
      if (child.kind === 'tools_discovered')
        discoveries.set(branch.tabId, child);
    }
  }
  const latestIssue = events.reduce<TraceEvent | undefined>((latest, event) => {
    if (!event.code || event.navigationPending) return latest;
    return !latest || event.timestamp >= latest.timestamp ? event : latest;
  }, undefined);

  const globalGroups = useMemo(() => {
    if (taskScoped) return undefined;
    const taskById = new Map<string, TaskDto>();
    for (const item of snapshot?.tasks ?? []) taskById.set(item.id, item);
    const buckets = new Map<
      string,
      { key: string; label: string; latest: number; events: TraceEvent[] }
    >();
    for (const event of events) {
      const key = event.taskId ?? '__system__';
      const existing = buckets.get(key);
      if (existing) {
        existing.events.push(event);
        if (event.timestamp > existing.latest)
          existing.latest = event.timestamp;
      } else {
        const label = event.taskId
          ? (taskById.get(event.taskId)?.title ?? t('Previous task'))
          : t('Runtime & adapters');
        buckets.set(key, {
          key,
          label,
          latest: event.timestamp,
          events: [event],
        });
      }
    }
    return [...buckets.values()]
      .sort((a, b) => b.latest - a.latest)
      .map((bucket) => ({
        key: bucket.key,
        label: bucket.label,
        tree: buildTaskTrace({
          task:
            bucket.key === '__system__' ? undefined : taskById.get(bucket.key),
          events: bucket.events,
          tabDetails,
          tools: snapshot?.tools,
          adapters: snapshot?.adapters,
        }).tree,
      }));
  }, [
    taskScoped,
    events,
    tabDetails,
    snapshot?.tasks,
    snapshot?.tools,
    snapshot?.adapters,
    language,
  ]);

  return (
    <section
      id={taskScoped && task ? `activity-${task.id}` : undefined}
      aria-label={t('Activity')}
      tabIndex={taskScoped ? -1 : undefined}
    >
      {!taskScoped && (
        <>
          <h3>{t('Recent activity')}</h3>
          <small>
            {t('Retains up to')} {MAX_TRACE_EVENTS}{' '}
            {t('events across all tasks.')}{' '}
            {total >= MAX_TRACE_EVENTS &&
              t('Older events may have been discarded.')}
          </small>
        </>
      )}
      {taskScoped && total >= MAX_TRACE_EVENTS && (
        <small>
          {t('Older events may be outside the')} {MAX_TRACE_EVENTS}
          {t('-event retention window across all tasks.')}
        </small>
      )}
      {taskScoped && (
        <>
          {latestIssue && (
            <p class="debug-meta">
              {t('Latest error ·')} {latestIssue.code} ·{' '}
              {shortTime(latestIssue.timestamp)}
            </p>
          )}
          {!!events.length && <EventLog events={events} />}
          {pages.size > 0 && (
            <ul
              class="discovery-summary"
              aria-label={t('Latest tool discovery by page')}
            >
              {[...pages.values()].map((branch) => {
                const discovery = discoveries.get(branch.tabId);
                return (
                  <li key={branch.tabId}>
                    {branch.pageTag} ·{' '}
                    {discovery
                      ? `${discoveryLabel(discovery)} · ${shortTime(discovery.timestamp)}`
                      : t('No discovery in loaded activity')}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {loadMore && (
        <div>
          {taskScoped && (
            <small>
              {t('Older activity is available and has not been loaded.')}
            </small>
          )}
          <button type="button" disabled={loading} onClick={loadMore}>
            {t('Load older activity')}
          </button>
        </div>
      )}
      {!events.length && !error && (
        <p>
          {loadMore || total >= MAX_TRACE_EVENTS
            ? t('No events for this task in the loaded activity.')
            : t('No activity yet.')}
        </p>
      )}
      {taskScoped && scopedTree && scopedTree.length > 0 && (
        <ol class="activity-tree">
          {scopedTree.map((node) => (
            <TreeNodeView key={node.id} node={node} />
          ))}
        </ol>
      )}
      {!taskScoped &&
        globalGroups?.map((group) => (
          <div key={group.key} class="activity-group">
            <h4 class="activity-group-title">{group.label}</h4>
            <ol class="activity-tree">
              {group.tree.map((node) => (
                <TreeNodeView key={node.id} node={node} />
              ))}
            </ol>
          </div>
        ))}
    </section>
  );
}

import { countLabel, language, t } from '../../ui/i18n.js';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { taskControlActions } from '@agent-tabset/domain';
import type { PauseReason } from '@agent-tabset/domain';
import type {
  DiscoveryReason,
  PanelSnapshot,
  TaskDto,
} from '@agent-tabset/protocol';
import { ConfirmButton, useAction } from '../../ui/actions.js';
import type { PanelSend } from '../../ui/actions.js';
import { Activity } from './activity.js';
import { SiteAccess } from './site-access.js';
import { AgentIcon, agentKind, agentLabel } from './agent-icon.js';
import {
  buildTaskTrace,
  formatArgEntries,
  formatDuration,
  hostOf,
  type BasicStep,
} from './task-trace.js';

const pauseExplanation: Record<PauseReason, Parameters<typeof t>[0]> = {
  AGENT_SWITCH:
    'The Gateway switched sessions or restarted for an upgrade. Return to the original agent to resume and rediscover tools.',
  USER_REQUESTED: 'Paused by request. Resume when you are ready.',
  USER_CLOSED_WORKSPACE:
    'All tabs in this task were closed. Start a new task or delete this one.',
  GATEWAY_DISCONNECTED:
    'The agent disconnected. Reconnect the Gateway, or complete or delete this task.',
};

function statusLabel(
  task: TaskDto,
  context: {
    idle: boolean;
    disconnectedAgent?: string;
    blocked: boolean;
    active: boolean;
  },
): { text: string; tone: string } {
  switch (task.state.status) {
    case 'PAUSED':
      return { text: t('Paused'), tone: 'paused' };
    case 'COMPLETED':
      return { text: t('Completed'), tone: 'finished' };
    case 'FAILED':
      return { text: t('Failed'), tone: 'failed' };
    case 'CREATED':
    case 'RUNNING':
      if (context.blocked)
        return { text: t('Site access needed'), tone: 'waiting' };
      if (context.disconnectedAgent)
        return {
          text: `${context.disconnectedAgent} ${t('disconnected')}`,
          tone: 'waiting',
        };
      if (context.active) return { text: t('Browser active'), tone: 'working' };
      if (task.state.status === 'CREATED')
        return { text: t('Waiting to start'), tone: 'waiting' };
      if (context.idle) return { text: t('Browser idle'), tone: 'idle' };
      return { text: t('Waiting for browser activity'), tone: 'waiting' };
  }
}

const progressReasons: Partial<
  Record<DiscoveryReason, Parameters<typeof t>[0]>
> = {
  HOST_PERMISSION_REQUIRED: 'Site access required',
  REQUEST_TIMEOUT: 'Timed out',
  REQUEST_CANCELLED: 'Cancelled',
  WEBMCP_TOOL_NOT_FOUND: 'Tool is no longer available on this page',
  WEBMCP_UNAVAILABLE: 'Browser tools are unavailable on this page',
  UNSUPPORTED_SITE: 'This page has no supported tools',
  ADAPTER_DISABLED: 'Matching adapter is disabled',
  USER_SCRIPTS_UNAVAILABLE: 'Enable Allow User Scripts to use the adapter',
  NO_TOOLS: 'No tools found',
};

function readableToolName(name: string): string {
  const label = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .trim();
  return label
    ? label.charAt(0).toUpperCase() + label.slice(1)
    : t('Tool call');
}

function relative(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds}${t('s ago')}`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}${t('m ago')}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}${t('h ago')}`;
  return `${Math.floor(hours / 24)}${t('d ago')}`;
}

function renderBasicStep(step: BasicStep, multiPage: boolean, debug: boolean) {
  switch (step.kind) {
    case 'open_page': {
      const showTag = multiPage || (!step.site && !step.title);
      return (
        <li key={step.id} class="task-step">
          <span>
            {t('Opened')}
            {showTag && <span class="task-step-tag">{step.pageTag}</span>}
            {showTag && (step.site || step.title) ? ' ' : ''}
            {step.site && <strong>{step.site}</strong>}
            {step.site && step.title ? ` · ${step.title}` : ''}
            {!step.site && step.title && <strong>{step.title}</strong>}
          </span>
        </li>
      );
    }
    case 'tool_call': {
      const argText =
        debug && step.args.length ? formatArgEntries(step.args) : '';
      return (
        <li key={step.id} class="task-step">
          <span>
            {multiPage && step.pageTag && (
              <>
                <span class="task-step-tag">{step.pageTag}</span>{' '}
              </>
            )}
            {step.site && <span class="task-step-site">{step.site} · </span>}
            {debug ? (
              <>
                {t('Called')} <code>{step.toolName}</code>
              </>
            ) : (
              readableToolName(step.toolName)
            )}
            {argText && <span class="task-step-args"> ({argText})</span>}
            {step.status === 'running' && (
              <span class="task-step-meta"> {t('· started')}</span>
            )}
            {step.status === 'failed' && (
              <span class="task-step-meta">
                {' · '}
                {step.errorCode
                  ? t(progressReasons[step.errorCode] ?? 'Failed')
                  : t('Failed')}
                {debug && step.errorCode ? ` (${step.errorCode})` : ''}
              </span>
            )}
            {!debug && step.status === 'completed' && (
              <span> {t('· succeeded')}</span>
            )}
            {debug &&
              step.status === 'completed' &&
              step.durationMs !== undefined && (
                <span class="task-step-meta">
                  {' · '}
                  {formatDuration(step.durationMs)}
                </span>
              )}
          </span>
        </li>
      );
    }
    case 'discovery': {
      const reason = step.code ?? step.reason;
      const label = step.navigationPending
        ? t('Page was still loading')
        : step.toolCount
          ? `${t('Discovered')} ${countLabel(step.toolCount, 'tool')}`
          : reason
            ? t(progressReasons[reason] ?? 'Could not discover tools')
            : t('No tools found');
      return (
        <li key={step.id} class="task-step">
          <span>
            {step.site ? `${step.site} · ` : ''}
            {label}
          </span>
        </li>
      );
    }
    case 'tab_state':
      return (
        <li key={step.id} class="task-step task-step-muted">
          <span>
            {step.action === 'closed' ? t('Closed') : t('Detached')}
            {step.pageTag && (
              <>
                <span class="task-step-tag">{step.pageTag}</span>
                {step.site ? ' ' : ''}
              </>
            )}
            {step.site ?? (!step.pageTag ? 'tab' : '')}
          </span>
        </li>
      );
    case 'task_state': {
      const label =
        step.status === 'COMPLETED'
          ? t('Completed task')
          : step.status === 'PAUSED'
            ? t('Paused task')
            : step.status === 'FAILED'
              ? t('Task failed')
              : t('Resumed task');
      return (
        <li key={step.id} class="task-step task-step-muted">
          <span>{label}</span>
        </li>
      );
    }
  }
}

const IDLE_MS = 5 * 60 * 1000;

export type IndexedTaskData = {
  tabDetails: Map<number, PanelSnapshot['tabDetails'][number]>;
  tabs: PanelSnapshot['tabs'];
  tools: PanelSnapshot['tools'];
  events: PanelSnapshot['activity'];
  lastActivity: number;
  connectionStatus:
    PanelSnapshot['connections'][number]['status'] | 'disconnected';
};

export function TaskCard({
  task,
  snapshot,
  send,
  hidden,
  activityTotal,
  historyIncomplete,
  activityUnavailable,
  activityMore,
  loadingActivity,
  activityError,
  debug,
  now,
  compact,
  revealFinished = false,
  indexed,
}: {
  task: TaskDto;
  snapshot: PanelSnapshot;
  send: PanelSend;
  hidden: boolean;
  activityTotal: number;
  historyIncomplete: boolean;
  activityUnavailable: boolean;
  activityMore: (() => void) | undefined;
  loadingActivity: boolean;
  activityError: string;
  debug: boolean;
  now: number;
  compact: boolean;
  revealFinished?: boolean;
  indexed?: IndexedTaskData;
}) {
  const action = useAction(send);
  const { run, busy } = action;
  const [expanded, setExpanded] = useState(revealFinished);
  const [open, setOpen] = useState(revealFinished);
  const developerDetails = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (revealFinished) {
      setOpen(true);
      setExpanded(true);
    }
  }, [revealFinished]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    if (!confirmDelete) return;
    const timer = setTimeout(() => setConfirmDelete(false), 3000);
    return () => clearTimeout(timer);
  }, [confirmDelete]);
  const toggleCompact = () => {
    const next = !open;
    setOpen(next);
    if (next) setExpanded(true);
  };

  const tabs =
    indexed?.tabs ??
    snapshot.tabs.filter((member) => member.taskId === task.id);
  const attached = tabs.filter((member) => member.membership === 'attached');
  const descriptions = useMemo(
    () =>
      indexed?.tabDetails ??
      new Map(snapshot.tabDetails.map((detail) => [detail.tabId, detail])),
    [indexed?.tabDetails, snapshot.tabDetails],
  );
  const tools =
    indexed?.tools ?? snapshot.tools.filter((tool) => tool.taskId === task.id);
  const taskEvents = useMemo(
    () =>
      indexed?.events ??
      snapshot.activity.filter((event) => event.taskId === task.id),
    [indexed?.events, snapshot.activity, task.id],
  );
  const trace = useMemo(
    () =>
      buildTaskTrace({
        task,
        events: taskEvents,
        tabs,
        tabDetails: descriptions,
        tools,
        adapters: snapshot.adapters,
        now,
      }),
    [
      task,
      taskEvents,
      tabs,
      descriptions,
      tools,
      snapshot.adapters,
      now,
      language,
    ],
  );
  const lastActivity =
    indexed?.lastActivity ??
    taskEvents.reduce(
      (latest, event) => Math.max(latest, event.timestamp),
      task.updatedAt,
    );
  const progress = snapshot.browserProgress?.find(
    (entry) => entry.taskId === task.id,
  );
  const idle =
    !progress &&
    !activityUnavailable &&
    (!historyIncomplete || taskEvents.length > 0) &&
    task.state.status === 'RUNNING' &&
    now - lastActivity >= IDLE_MS;
  const agent = agentLabel(task);
  const completedCalls = taskEvents.filter(
    (event) => event.type === 'TOOL_CALL_COMPLETED',
  ).length;
  const connectionStatus =
    indexed?.connectionStatus ??
    snapshot.connections.find(
      (peer) => peer.connection?.connectionId === task.owner.connectionId,
    )?.status ??
    'disconnected';
  const disconnected = connectionStatus !== 'connected';
  const blockedPages = snapshot.runtimeAttention.issues.filter(
    (issue) =>
      issue.kind === 'permission_required' &&
      issue.taskId === task.id &&
      attached.some((tab) => tab.tabId === issue.tabId),
  );
  const status = statusLabel(task, {
    idle,
    ...(disconnected ? { disconnectedAgent: agent } : {}),
    blocked: blockedPages.length > 0,
    active: Boolean(progress),
  });
  const controls = taskControlActions(task.state.status).filter(
    (control) =>
      control !== 'resume' ||
      (attached.length > 0 &&
        (task.state.status !== 'COMPLETED' || !disconnected)),
  );
  const showPages = tabs.length > 0;
  const controlVersion = `${task.updatedAt}:${task.title}:${task.state.status}:${task.owner.connectionId}:${hidden}`;
  const isTerminal =
    task.state.status === 'COMPLETED' || task.state.status === 'FAILED';
  const statusPagesCount = attached.length;
  const latestStep = trace.steps.reduce<BasicStep | undefined>(
    (latest, step) =>
      step.kind !== 'task_state' && step.timestamp >= (latest?.timestamp ?? 0)
        ? step
        : latest,
    undefined,
  );
  const market = snapshot.marketplace?.origin;
  const missingTools =
    latestStep?.kind === 'discovery' &&
    !latestStep.navigationPending &&
    !latestStep.toolCount &&
    (latestStep.reason === 'NO_TOOLS' ||
      latestStep.reason === 'UNSUPPORTED_SITE') &&
    attached.some((member) => member.tabId === latestStep.tabId) &&
    !tools.some((tool) => tool.tabId === latestStep.tabId);
  const progressLabel = progress
    ? {
        opening: t('Opening page'),
        discovering: t('Discovering tools'),
        calling: t('Calling tool'),
      }[progress.operation]
    : undefined;

  return (
    <article hidden={hidden} id={`task-${task.id}`}>
      <div
        class={compact ? 'task-heading task-heading-compact' : 'task-heading'}
        onClick={compact ? toggleCompact : undefined}
      >
        <span
          class="agent-icon"
          role="img"
          aria-label={`${t('Agent')}: ${agent}`}
          title={agent}
          data-agent={agentKind(task)}
        >
          <AgentIcon kind={agentKind(task)} />
        </span>
        <h3>{task.title}</h3>
        {compact && (
          <small class="task-summary-time">
            {status.text} · {relative(task.updatedAt, now)}
          </small>
        )}
        {compact && (
          <button
            type="button"
            id={`task-summary-${task.id}`}
            class="task-expand"
            aria-label={open ? t('Hide task details') : t('Show task details')}
            aria-expanded={open}
            onClick={(event) => {
              event.stopPropagation();
              toggleCompact();
            }}
          >
            {open ? '▾' : '▸'}
          </button>
        )}
      </div>
      <div class="task-body" hidden={compact && !open}>
        <p class="task-meta">
          {!compact && (
            <span class={`task-status ${status.tone}`}>{status.text}</span>
          )}
          <span class="task-last-activity">
            {historyIncomplete && taskEvents.length === 0
              ? t('Browser history incomplete')
              : `${historyIncomplete ? t('Last recorded activity') : t('Last activity')} ${relative(lastActivity, now)}`}
            {statusPagesCount > 0 &&
              ` · ${countLabel(statusPagesCount, 'open page')}`}
            {trace.invokedToolCount > 0 &&
              ` · ${countLabel(trace.invokedToolCount, 'tool')}${historyIncomplete ? ' ' + t('in loaded history') : ''}`}
          </span>
        </p>
        {!isTerminal &&
          blockedPages.map(
            (issue) =>
              issue.kind === 'permission_required' && (
                <div class="task-notice" key={`${issue.tabId}-${issue.origin}`}>
                  <SiteAccess issue={issue} send={send} />
                </div>
              ),
          )}
        {expanded && (
          <p>
            {attached.length} {t('attached tabs ·')} {completedCalls}{' '}
            {t('completed calls in loaded history')}
          </p>
        )}
        {task.description && <p>{task.description}</p>}
        {task.nextStep && (
          <p class="task-next-step">
            <strong>{t('Agent’s next step')}</strong> · {task.nextStep}
          </p>
        )}
        {!compact &&
          (progressLabel ? (
            <p
              class="task-browser-progress"
              aria-label={t('Current browser activity')}
              aria-live="polite"
            >
              {progressLabel}
              {progress?.origin ? ` · ${hostOf(progress.origin)}` : ''}
            </p>
          ) : (
            !expanded &&
            latestStep &&
            !(
              blockedPages.length &&
              latestStep.kind === 'discovery' &&
              latestStep.code === 'HOST_PERMISSION_REQUIRED'
            ) && (
              <ol class="task-steps" aria-label={t('Latest progress')}>
                {renderBasicStep(latestStep, false, false)}
              </ol>
            )
          ))}
        {!compact && !isTerminal && !progress && market && missingTools && (
          <div class="runtime-issues">
            <p>
              {t(
                'Check the marketplace for a matching adapter. After installation ask your agent to discover tools again in this task.',
              )}
            </p>
            <button
              class="ghost"
              onClick={() => {
                void chrome.tabs.create({ url: market });
              }}
            >
              {t('Browse adapters')}
            </button>
          </div>
        )}
        {task.state.status === 'PAUSED' && (
          <p>{t(pauseExplanation[task.state.reason])}</p>
        )}

        {controls.length > 0 && (
          <div class="task-actions" aria-label={t('Task controls')}>
            {controls.map((control) => {
              const label = {
                pause: t('Pause'),
                resume: t('Resume'),
                complete: t('Complete'),
              }[control];
              const perform = () => {
                void action.run({
                  method: 'task.control',
                  taskId: task.id,
                  action: control,
                });
              };
              const primary =
                blockedPages.length === 0 &&
                (control === 'pause' || control === 'resume');
              return control === 'complete' ? (
                <ConfirmButton
                  key={control}
                  label={label}
                  version={controlVersion}
                  disabled={action.busy}
                  description={t('Open browser tabs will be kept.')}
                  onConfirm={perform}
                />
              ) : (
                <button
                  key={control}
                  class={primary ? 'primary' : ''}
                  disabled={action.busy}
                  onClick={perform}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
        {action.feedback}

        {task.state.status === 'PAUSED' &&
          task.state.reason !== 'USER_CLOSED_WORKSPACE' &&
          attached.length === 0 && (
            <p>{t('No open tabs remain to resume this task.')}</p>
          )}

        <button
          class="link-button"
          aria-expanded={expanded}
          aria-controls={`details-${task.id}`}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t('Hide details') : t('Task details')}
        </button>
        {debug && (
          <button
            class="link-button task-activity-link"
            type="button"
            aria-controls={`activity-${task.id}`}
            onClick={() => {
              setExpanded(true);
              if (developerDetails.current)
                developerDetails.current.open = true;
              requestAnimationFrame(() => {
                const activity = document.getElementById(`activity-${task.id}`);
                activity?.focus({ preventScroll: true });
                activity?.scrollIntoView({ block: 'start' });
              });
            }}
          >
            {t('Open task activity')}
          </button>
        )}
        <div id={`details-${task.id}`} hidden={!expanded}>
          <section aria-label={t('Task overview')}>
            <p class="task-detail-meta">
              {t('Created')} {relative(task.createdAt, now)} · {agent}
              {isTerminal && trace.taskDurationMs > 0
                ? ` · ${formatDuration(trace.taskDurationMs)}`
                : ''}
            </p>
            {isTerminal && latestStep && (
              <ol class="task-steps" aria-label={t('Last browser activity')}>
                {renderBasicStep(latestStep, false, false)}
              </ol>
            )}
            {isTerminal && historyIncomplete && !latestStep && (
              <small>{t('Browser history for this task is incomplete.')}</small>
            )}
            {isTerminal && attached.length === 0 && (
              <p>{t('No open tabs remain.')}</p>
            )}
            {task.state.status === 'CREATED' && tabs.length === 0 && (
              <p>
                {t('No pages yet. Ask the agent to open a page in this task.')}
              </p>
            )}
          </section>
          {showPages && (
            <section aria-label={t('Task pages')}>
              <h4>{t('Pages')}</h4>
              <ul class="task-pages">
                {tabs.map((member) => {
                  const detail = descriptions.get(member.tabId);
                  const pageInfo = trace.pagesByTabId.get(member.tabId);
                  const label =
                    pageInfo?.title ??
                    detail?.title ??
                    pageInfo?.site ??
                    (hostOf(detail?.url) || undefined) ??
                    t('Unnamed page');
                  return (
                    <li key={member.tabId}>
                      <div class="task-page-title">
                        {pageInfo && (
                          <>
                            <span class="task-step-tag">
                              {pageInfo.tag}
                            </span>{' '}
                          </>
                        )}
                        {label} ·{' '}
                        {debug
                          ? member.membership
                          : member.membership === 'attached'
                            ? t('In workspace')
                            : t('Moved out of workspace')}
                      </div>
                      {debug ? (
                        <small>{detail?.url ?? pageInfo?.site ?? ''}</small>
                      ) : (
                        detail?.url &&
                        hostOf(detail.url) !== label && (
                          <small>{hostOf(detail.url)}</small>
                        )
                      )}
                      {member.membership === 'attached' &&
                        (task.state.status === 'RUNNING' ||
                          task.state.status === 'PAUSED') && (
                          <div class="action-row">
                            {(['focus', 'close'] as const).map((control) => (
                              <button
                                disabled={busy}
                                key={control}
                                onClick={() => {
                                  void run({
                                    method: 'tab.control',
                                    taskId: task.id,
                                    tabId: member.tabId,
                                    action: control,
                                  });
                                }}
                              >
                                {control === 'focus'
                                  ? t('Focus tab')
                                  : t('Close tab')}
                              </button>
                            ))}
                          </div>
                        )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {task.plan?.length ? (
            <section aria-label={t('Plan')}>
              <h4>{t('Plan')}</h4>
              <small>
                {t(
                  'Provided by the agent. Steps below show recorded browser activity.',
                )}
              </small>
              <ol class="task-plan">
                {task.plan.map((step, index) => (
                  <li key={`${index}-${step}`}>{step}</li>
                ))}
              </ol>
            </section>
          ) : null}

          {trace.steps.length > 0 && (
            <section aria-label={t('Execution steps')}>
              <h4>{t('Steps')}</h4>
              {historyIncomplete && (
                <small>
                  {t('Steps reflect the activity loaded for this task.')}
                </small>
              )}
              <ol class="task-steps">
                {trace.steps.map((step) =>
                  renderBasicStep(step, trace.pagesUsedCount > 1, debug),
                )}
              </ol>
            </section>
          )}

          {debug && (
            <details class="developer-details" ref={developerDetails}>
              <summary>{t('Developer details')}</summary>
              <section class="debug-overview" aria-label={t('Debug overview')}>
                <div class="debug-stats">
                  <div class="debug-stat">
                    <span class="debug-stat-label">{t('Pages')}</span>
                    <strong class="debug-stat-value">
                      {trace.pagesUsedCount}
                    </strong>
                  </div>
                  <div class="debug-stat">
                    <span class="debug-stat-label">{t('Tools')}</span>
                    <strong class="debug-stat-value">
                      {trace.invokedToolCount}
                    </strong>
                    <small class="debug-stat-sub">
                      {trace.totalCallCount > 0
                        ? `${countLabel(trace.totalCallCount, 'call')}`
                        : t('none called')}
                    </small>
                  </div>
                  <div class="debug-stat">
                    <span class="debug-stat-label">{t('Duration')}</span>
                    <strong class="debug-stat-value">
                      {trace.taskDurationMs > 0
                        ? formatDuration(trace.taskDurationMs)
                        : '—'}
                    </strong>
                    <small class="debug-stat-sub">
                      {trace.hasToolDuration
                        ? `${formatDuration(trace.totalToolDurationMs)} ${t('in tools')}`
                        : t('no tool time')}
                    </small>
                  </div>
                </div>
                <small class="debug-meta">
                  {task.state.status} · {agent} ({task.owner.client.type}) ·{' '}
                  {connectionStatus}
                </small>
                <small class="debug-meta">
                  {t('Task ID:')} {task.id}
                </small>
              </section>
              <Activity
                events={taskEvents}
                total={activityTotal}
                loadMore={activityMore}
                loading={loadingActivity}
                error={activityError}
                snapshot={snapshot}
                task={task}
                taskScoped
              />
            </details>
          )}
        </div>
        <div class="task-danger">
          {confirmDelete ? (
            <>
              <div class="task-danger-actions">
                <button
                  class="primary"
                  data-armed="true"
                  disabled={action.busy}
                  onClick={() => {
                    setConfirmDelete(false);
                    void action.run({ method: 'task.delete', taskId: task.id });
                  }}
                >
                  {t('Confirm delete')}
                </button>
                <button
                  class="ghost"
                  disabled={action.busy}
                  onClick={() => setConfirmDelete(false)}
                >
                  {t('Cancel')}
                </button>
              </div>
              <small>
                {t(
                  'Removes this task and closes tabs still in its group. This cannot be undone.',
                )}
              </small>
            </>
          ) : (
            <button
              class="ink"
              type="button"
              disabled={action.busy}
              onClick={() => setConfirmDelete(true)}
            >
              {t('Delete task')}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

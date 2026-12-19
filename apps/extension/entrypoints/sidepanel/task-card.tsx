import { recoveryHint, userError } from '../../ui/recovery.js';
import { countLabel, language, t } from '../../ui/i18n.js';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { taskControlActions } from '@agent-tabset/domain';
import type { PauseReason } from '@agent-tabset/domain';
import type { PanelSnapshot, TaskDto } from '@agent-tabset/protocol';
import { ConfirmButton, useAction } from '../../ui/actions.js';
import type { PanelSend } from '../../ui/actions.js';
import { Activity, FailureDetails } from './activity.js';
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

type PageAction = Exclude<BasicStep, { kind: 'open_page' | 'task_state' }>;

function renderSteps(
  steps: BasicStep[],
  multiPage: boolean,
  debug: boolean,
  compact: boolean,
) {
  const rows = [];
  let group: { tag: string; children: PageAction[] } | undefined;
  for (const step of steps) {
    if (!multiPage || step.kind === 'task_state' || !step.pageTag) {
      group = undefined;
      rows.push({ step, children: [] });
    } else if (step.kind === 'open_page' || group?.tag !== step.pageTag) {
      const children = step.kind === 'open_page' ? [] : [step];
      group = { tag: step.pageTag, children };
      rows.push({ step, children });
    } else {
      group.children.push(step);
    }
  }
  return rows.map(({ step, children }) => {
    if (step.kind !== 'open_page' && !children.length)
      return renderBasicStep(step, debug, compact);
    const opened = step.kind === 'open_page';
    const title = opened ? step.title : undefined;
    const site = 'site' in step ? step.site : undefined;
    const showSite = site && !(compact && title);
    return (
      <li key={step.id} class="task-step">
        {opened && t('Opened')}{' '}
        {(multiPage || (!site && !title)) && 'pageTag' in step && (
          <span class="task-step-tag">{step.pageTag}</span>
        )}{' '}
        {showSite && <strong>{site}</strong>}
        {showSite && title ? ` · ${title}` : ''}
        {!showSite && title && <strong>{title}</strong>}
        {children.length > 0 && (
          <ol class="page-steps">
            {children.map((child) => renderBasicStep(child, debug, compact))}
          </ol>
        )}
      </li>
    );
  });
}

function renderBasicStep(
  step: Exclude<BasicStep, { kind: 'open_page' }>,
  debug: boolean,
  compact: boolean,
) {
  switch (step.kind) {
    case 'tool_call': {
      const argText =
        debug && step.args.length ? formatArgEntries(step.args) : '';
      return (
        <li key={step.id} class="task-step" data-outcome={step.status}>
          <span>
            {step.site && !compact && (
              <span class="task-step-site">{step.site} · </span>
            )}
            {debug ? (
              <>
                {t('Called')} <code>{step.toolName}</code>
              </>
            ) : (
              readableToolName(step.toolName)
            )}
            {argText && <span class="task-step-args"> ({argText})</span>}
          </span>
          <div class="step-tags">
            <span class="tag step-result">
              {step.status === 'running'
                ? t('Running')
                : step.status === 'failed'
                  ? t('Failed')
                  : t('Succeeded')}
            </span>
            {step.risk && (
              <span class="tag" data-risk={step.risk}>
                {step.risk === 'READ'
                  ? t('Read-only')
                  : step.risk === 'WRITE'
                    ? t('Write')
                    : t('Consequential')}
              </span>
            )}
            {step.durationMs !== undefined && (
              <span class="tag">{formatDuration(step.durationMs)}</span>
            )}
          </div>
          {debug && step.status === 'failed' && step.failure && (
            <FailureDetails failure={step.failure} />
          )}
          {step.status === 'failed' && step.errorCode && (
            <span class="task-step-meta">
              {recoveryHint(step.errorCode)}
              {debug ? ` (${step.errorCode})` : ''}
            </span>
          )}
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
            ? recoveryHint(reason)
            : t('No tools found');
      return (
        <li key={step.id} class="task-step">
          <span>
            {!compact && step.site ? `${step.site} · ` : ''}
            {label}
            {step.durationMs !== undefined && (
              <>
                {' '}
                <span class="tag">{formatDuration(step.durationMs)}</span>
              </>
            )}
          </span>
        </li>
      );
    }
    case 'tab_state':
      return (
        <li key={step.id} class="task-step task-step-muted">
          <span>
            {step.action === 'closed' ? t('Closed') : t('Detached')}
            {!compact && step.site ? ' ' + step.site : ''}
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
  saved,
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
  saved?: string[] | undefined;
  revealFinished?: boolean;
  indexed?: IndexedTaskData;
}) {
  const action = useAction(send);
  const { run, busy } = action;
  const [expanded, setExpanded] = useState(revealFinished);
  const developerDetails = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (revealFinished) setExpanded(true);
  }, [revealFinished]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    if (!confirmDelete) return;
    const timer = setTimeout(() => setConfirmDelete(false), 3000);
    return () => clearTimeout(timer);
  }, [confirmDelete]);
  const toggleDetails = () => {
    setConfirmDelete(false);
    setExpanded(!expanded);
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
  const [notice, setNotice] = useState('');
  const currentPages = [
    ...new Set(
      attached.flatMap((tab) => {
        const raw = descriptions.get(tab.tabId)?.url;
        if (!raw) return [];
        const url = new URL(raw);
        return url.protocol === 'https:' || url.protocol === 'http:'
          ? [url.origin + url.pathname]
          : [];
      }),
    ),
  ];
  const pages =
    saved ??
    (currentPages.length
      ? currentPages
      : [
          ...new Set(
            taskEvents.flatMap((event) =>
              event.type === 'TAB_OPENED' && event.origin
                ? [event.origin + '/']
                : [],
            ),
          ),
        ]);
  const missing = pages.filter((page) => !currentPages.includes(page));
  const key = 'workspace:' + task.id;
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
      (peer) =>
        peer.owners?.includes(task.owner.connectionId) ??
        peer.connection?.connectionId === task.owner.connectionId,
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
  const controls = taskControlActions(task.state.status);
  const toggleAction = controls.includes('pause')
    ? 'pause'
    : task.state.status === 'PAUSED' && attached.length
      ? 'resume'
      : undefined;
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
  const steps = compact
    ? trace.steps.filter(
        (step) =>
          step.kind !== 'task_state' &&
          (debug ||
            step === latestStep ||
            step.kind !== 'discovery' ||
            !step.toolCount),
      )
    : trace.steps;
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
    <article
      hidden={hidden}
      id={`task-${task.id}`}
      class={compact ? 'finished-task' : undefined}
    >
      <div
        class={compact ? 'task-heading task-heading-compact' : 'task-heading'}
        onClick={compact ? toggleDetails : undefined}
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
        <div class="task-title">
          <h3>{task.title}</h3>
          {saved && <small>{t('Pinned')}</small>}
          {compact && (
            <small class="task-summary-time">
              <span data-state={task.state.status}>{status.text}</span> ·{' '}
              {agent} · {relative(task.updatedAt, now)}
              {trace.taskDurationMs > 0 &&
                ` · ${t('Duration')} ${formatDuration(trace.taskDurationMs)}`}
            </small>
          )}
        </div>
        {compact && (
          <button
            type="button"
            id={`task-summary-${task.id}`}
            class="task-expand"
            aria-label={
              expanded ? t('Hide task details') : t('Show task details')
            }
            aria-controls={`details-${task.id}`}
            aria-expanded={expanded}
            onClick={(event) => {
              event.stopPropagation();
              toggleDetails();
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="m5 3 5 5-5 5"
                fill="none"
                stroke="currentColor"
                stroke-width="1.7"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>
        )}
      </div>
      {compact && task.state.status === 'COMPLETED' && task.summary && (
        <section
          class="task-result"
          aria-label={t('Assistant summary')}
          data-expanded={expanded}
        >
          <strong>{t('Assistant summary')}</strong>
          <p>{task.summary}</p>
        </section>
      )}
      <div class="task-body" hidden={compact && !expanded}>
        {!compact && (
          <p class="task-meta">
            <span class={`task-status ${status.tone}`}>{status.text}</span>
            <span class="task-last-activity">
              {!disconnected && <>{agent} · </>}
              {debug && historyIncomplete
                ? taskEvents.length === 0
                  ? t('Browser history incomplete')
                  : `${t('Last recorded activity')} ${relative(lastActivity, now)}`
                : relative(lastActivity, now)}
              {statusPagesCount > 0 &&
                ` · ${countLabel(statusPagesCount, 'open page')}`}
              {trace.invokedToolCount > 0 &&
                (debug || !historyIncomplete) &&
                ` · ${countLabel(trace.invokedToolCount, 'tool')}${historyIncomplete ? ' ' + t('in loaded history') : ''}`}
            </span>
          </p>
        )}
        {!isTerminal &&
          blockedPages.map(
            (issue) =>
              issue.kind === 'permission_required' && (
                <div class="task-notice" key={`${issue.tabId}-${issue.origin}`}>
                  <SiteAccess issue={issue} send={send} />
                </div>
              ),
          )}
        {debug && !compact && expanded && (
          <p class="debug-meta">
            {attached.length} {t('attached tabs ·')} {completedCalls}{' '}
            {t('completed calls in loaded history')}
          </p>
        )}
        {!compact && task.description && (expanded || !task.nextStep) && (
          <p>{task.description}</p>
        )}
        {!compact && task.nextStep && (
          <p class="task-next-step">
            <strong>{t('Agent’s next step')}</strong>{' '}
            <span>{task.nextStep}</span>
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
                {renderSteps([latestStep], false, false, false)}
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

        {task.state.status === 'FAILED' && (
          <p role="alert">{userError(task.state.error, debug)}</p>
        )}
        {!compact && disconnected && (
          <button
            class="link-button"
            onClick={() =>
              void chrome.tabs.create({
                url: chrome.runtime.getURL('options.html#section-gateway'),
              })
            }
          >
            {t('Open Gateway settings')}
          </button>
        )}
        {!compact &&
          !progress &&
          latestStep?.kind === 'tool_call' &&
          latestStep.status === 'failed' &&
          (latestStep.errorCode === 'OUTCOME_UNKNOWN' ||
            latestStep.errorCode === 'REQUEST_TIMEOUT' ||
            latestStep.errorCode === 'RESPONSE_TOO_LARGE') &&
          attached.some((tab) => tab.tabId === latestStep.tabId) && (
            <button
              class="ghost"
              disabled={busy}
              onClick={() => {
                void run({
                  method: 'tab.control',
                  taskId: task.id,
                  tabId: latestStep.tabId,
                  action: 'focus',
                });
              }}
            >
              {t('Open page to check the result')}
            </button>
          )}
        {action.feedback}

        {task.state.status === 'PAUSED' &&
          task.state.reason !== 'USER_CLOSED_WORKSPACE' &&
          attached.length === 0 && (
            <p>{t('No open tabs remain to resume this task.')}</p>
          )}

        {!compact && (
          <div class="task-actions" aria-label={t('Task controls')}>
            {toggleAction && (
              <button
                class={
                  toggleAction === 'resume' && !blockedPages.length
                    ? 'primary'
                    : ''
                }
                disabled={busy}
                onClick={() => {
                  void run({
                    method: 'task.control',
                    taskId: task.id,
                    action: toggleAction,
                  });
                }}
              >
                {toggleAction === 'pause' ? t('Pause') : t('Resume')}
              </button>
            )}
            <button
              class="link-button"
              aria-expanded={expanded}
              aria-controls={`details-${task.id}`}
              onClick={toggleDetails}
            >
              {expanded ? t('Hide details') : t('Task details')}
            </button>
          </div>
        )}
        {debug && !compact && (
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
          {expanded && !compact && (
            <details class="workspace-actions">
              <summary>{t('Save or restore workspace')}</summary>
              <p>
                {t(
                  'Review paths before saving locally. Queries and fragments are removed.',
                )}
              </p>
              {!saved && !currentPages.length && (
                <p>{t('Only recorded site home pages are available.')}</p>
              )}
              <ol>
                {pages.map((page) => (
                  <li key={page}>{page}</li>
                ))}
              </ol>
              <button
                class="ghost"
                disabled={!saved && pages.length > 20}
                onClick={() => {
                  void (
                    saved
                      ? chrome.storage.local.remove(key)
                      : chrome.storage.local.set({ [key]: pages })
                  ).catch(() => setNotice(t('Could not save workspace')));
                }}
              >
                {saved ? t('Unpin and forget pages') : t('Pin and save pages')}
              </button>
              {task.state.status === 'PAUSED' &&
                missing.length > 0 &&
                missing.length <= 20 && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          t('Open missing pages in this paused task?') +
                            '\n' +
                            missing.join('\n'),
                        )
                      )
                        void run({
                          method: 'workspace.restore',
                          taskId: task.id,
                          pages: missing,
                        });
                    }}
                  >
                    {t('Restore missing pages')} ({missing.length})
                  </button>
                )}
              <button
                class="ghost"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(
                      t(
                        'Create a new task with these pages and plan. Ask before acting.',
                      ) +
                        '\n' +
                        JSON.stringify({
                          title: task.title,
                          plan: task.plan,
                          pages,
                        }),
                    )
                    .then(
                      () => setNotice(t('Template copied')),
                      () => setNotice(t('Copy failed')),
                    )
                }
              >
                {t('Copy task template')}
              </button>
              {notice && <p role="status">{notice}</p>}
            </details>
          )}
          <section aria-label={t('Task overview')}>
            {compact ? (
              task.description &&
              task.description !== task.title && (
                <p class="finished-description">{task.description}</p>
              )
            ) : (
              <p class="task-detail-meta">
                {t('Created')} {relative(task.createdAt, now)} · {agent}
              </p>
            )}
            {task.state.status === 'CREATED' && tabs.length === 0 && (
              <p>
                {t('No pages yet. Ask the agent to open a page in this task.')}
              </p>
            )}
            {!compact && tabs.length > 0 && (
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
                {!compact && (
                  <small>
                    {t(
                      'Provided by the agent. Steps below show recorded browser activity.',
                    )}
                  </small>
                )}
                <ol class="task-plan">
                  {task.plan.map((step, index) => (
                    <li key={`${index}-${step}`}>{step}</li>
                  ))}
                </ol>
              </section>
            ) : null}

            {(compact || steps.length > 0) && (
              <section aria-label={t('Execution steps')}>
                <h4>{t('Execution steps')}</h4>
                {steps.length > 0 && (
                  <ol
                    class={
                      compact && !debug
                        ? 'task-steps history-timeline'
                        : 'task-steps'
                    }
                  >
                    {renderSteps(
                      steps,
                      trace.pagesUsedCount > 1,
                      debug,
                      compact && !debug,
                    )}
                  </ol>
                )}
                {!steps.length && !historyIncomplete && (
                  <small>{t('No browser steps recorded.')}</small>
                )}
                {historyIncomplete && (
                  <small>
                    {t('Steps reflect the activity loaded for this task.')}
                  </small>
                )}
                {compact && activityMore && !debug && (
                  <button
                    class="link-button"
                    disabled={loadingActivity}
                    onClick={activityMore}
                  >
                    {t('Load older activity')}
                  </button>
                )}
                {compact && activityError && !debug && (
                  <p role="alert">{activityError}</p>
                )}
              </section>
            )}
            {compact && trace.pagesUsedCount > 1 && (
              <section aria-label={t('Task pages')}>
                <h4>{t('Pages')}</h4>
                <ul class="finished-pages">
                  {[...trace.pagesByTabId.values()].map((page) => (
                    <li key={page.tabId}>
                      <span class="task-step-tag">{page.tag}</span>
                      <span>
                        {page.title ?? page.site ?? t('Unnamed page')}
                        {page.title && page.site && <small>{page.site}</small>}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </section>
          {expanded && controls.includes('complete') && (
            <div class="task-finish">
              <ConfirmButton
                label={t('Complete')}
                version={controlVersion}
                disabled={busy}
                description={t('Open browser tabs will be kept.')}
                onConfirm={() => {
                  void run({
                    method: 'task.control',
                    taskId: task.id,
                    action: 'complete',
                  });
                }}
              />
            </div>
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
                  <br />
                  connectionId {task.owner.connectionId}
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
        <div class="task-danger" hidden={!expanded}>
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

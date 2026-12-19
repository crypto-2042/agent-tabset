import { userError } from '../../ui/recovery.js';
import { SettingsIcon } from '../../ui/settings-icon.js';
import { t, watchAppearance } from '../../ui/i18n.js';
import { readPage } from '../../ui/panel-read.js';
import { PanelRefresh } from '../../ui/panel-refresh.js';
import { subscribeToPanelUpdates } from '../../ui/panel-updates.js';
import {
  WorkspacePagesSchema,
  safeParse,
  MAX_LIST_ITEMS,
  MAX_TRACE_EVENTS,
  RuntimeFailure,
} from '@agent-tabset/protocol';
import type { PanelSection } from '@agent-tabset/protocol';
import { History } from './history.js';
import { TaskCard } from './task-card.js';
import type { PanelSend } from '../../ui/actions.js';
import { Attention } from './attention.js';
import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  PanelRequestSchema,
  PanelResponseSchema,
  parse,
  safeError,
} from '@agent-tabset/protocol';
import type { PanelSnapshot } from '@agent-tabset/protocol';
import '../../ui/style.css';

function openSettings() {
  void chrome.runtime.openOptionsPage();
}

function Panel() {
  const [snapshot, setSnapshot] = useState<PanelSnapshot>();
  const [selectedTaskTab, setTaskTab] = useState<'active' | 'finished'>();
  const [completedTaskId, setCompletedTaskId] = useState<string>();
  const [finishedTarget, setFinishedTarget] = useState<string>();
  const previousTasks = useRef<PanelSnapshot['tasks']>();
  const currentSnapshot = useRef<PanelSnapshot>();
  currentSnapshot.current = snapshot;
  const lastSnapshotJson = useRef('');
  const adaptersLoaded = useRef(false);
  const [activityCursor, setActivityCursor] = useState<string>();
  const [activityTotal, setActivityTotal] = useState(0);
  const [activityError, setActivityError] = useState('');
  const [loadingActivity, setLoadingActivity] = useState(false);
  const activityRevision = useRef('');
  const activityLoading = useRef(false);
  const readRef = useRef<(sections: PanelSection[]) => Promise<void>>(
    async () => {},
  );
  const refreshRef = useRef<PanelRefresh>();
  const [oversized, setOversized] = useState(false);
  const [snapshotError, setSnapshotError] = useState('');
  const sequence = useRef(0);
  const applied = useRef(0);
  // Relative times refresh without waiting for a new server event.
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  // Only load the adapters section when historical trace events reference an
  // adapter toolId without a recorded toolName, so normal startup pays zero
  // IndexedDB/SHA-256 cost.
  const needsAdapterMetadata = useMemo(
    () =>
      (snapshot?.activity ?? []).some(
        (event) =>
          !event.toolName &&
          (event.toolId?.startsWith('adapter:') === true ||
            event.adapterId !== undefined),
      ),
    [snapshot?.activity],
  );
  useEffect(() => {
    if (needsAdapterMetadata && !adaptersLoaded.current) {
      void refreshRef.current?.request(['adapters']);
    }
  }, [needsAdapterMetadata]);
  const send: PanelSend = async (input, onError) => {
    const serial = ++sequence.current;
    const request = parse(PanelRequestSchema, input);
    const reading = request.method === 'panel.snapshot';
    try {
      const raw: unknown = await chrome.runtime.sendMessage(request);
      const response = parse(PanelResponseSchema, raw);
      if (response.ok) {
        if (serial >= applied.current) {
          applied.current = serial;
          adaptersLoaded.current = true;
          currentSnapshot.current = response.snapshot;
          lastSnapshotJson.current = JSON.stringify(response.snapshot);
          setSnapshot(response.snapshot);
          setActivityCursor(undefined);
          setActivityTotal(response.snapshot.activity.length);
          activityRevision.current = '';

          if (reading) setSnapshotError('');
        }
        return true;
      }
      if (reading) {
        if (serial >= applied.current) {
          applied.current = serial;
          setSnapshotError(
            userError(response.error, currentSnapshot.current?.debugMode),
          );
        }
      } else
        onError?.(
          userError(response.error, currentSnapshot.current?.debugMode),
        );
    } catch (cause) {
      if (reading) {
        if (serial >= applied.current) {
          applied.current = serial;
          setSnapshotError(
            userError(safeError(cause), currentSnapshot.current?.debugMode),
          );
        }
      } else
        onError?.(
          userError(safeError(cause), currentSnapshot.current?.debugMode),
        );
    }
    return false;
  };
  readRef.current = async (requested) => {
    const current = currentSnapshot.current;
    const sections: PanelSection[] = current
      ? requested.filter(
          (section) =>
            section !== 'adapters' ||
            adaptersLoaded.current ||
            current.activity.some(
              (event) =>
                !event.toolName &&
                (event.toolId?.startsWith('adapter:') === true ||
                  event.adapterId !== undefined),
            ),
        )
      : ['live', 'activity'];
    if (!sections.length) return;
    const serial = ++sequence.current;
    const pages = await Promise.allSettled(
      sections.map((section) => readPage(section)),
    );
    if (serial < applied.current) return;
    let next = currentSnapshot.current;
    const live = pages[sections.indexOf('live')];
    if (live?.status === 'rejected') {
      setOversized(safeError(live.reason).code === 'RESPONSE_TOO_LARGE');
      setSnapshotError(
        userError(safeError(live.reason), currentSnapshot.current?.debugMode),
      );
    } else if (live?.value.section === 'live') {
      setOversized(false);
      next = {
        ...live.value.data,
        adapters: next?.adapters ?? [],
        activity: next?.activity ?? [],
      };
      setSnapshotError('');
    }
    for (const [index, result] of pages.entries()) {
      if (result.status === 'rejected') {
        if (sections[index] === 'activity')
          setActivityError(
            `${t('Activity refresh')}: ${userError(safeError(result.reason), next?.debugMode)}`,
          );
        continue;
      }
      const page = result.value;
      if (!next) continue;
      if (page.section === 'adapters') {
        adaptersLoaded.current = true;
        next = { ...next, adapters: page.data };
      }
      if (page.section === 'activity') {
        if (activityRevision.current !== page.data.revision) {
          next = { ...next, activity: page.data.items.slice().reverse() };
          activityRevision.current = page.data.revision;
          setActivityCursor(page.data.nextCursor);
        }
        setActivityTotal(page.data.total);
        setActivityError('');
      }
    }
    applied.current = serial;
    if (!next) return;
    const nextJson = JSON.stringify(next);
    if (nextJson !== lastSnapshotJson.current) {
      lastSnapshotJson.current = nextJson;
      currentSnapshot.current = next;
      setSnapshot(next);
    }
  };
  async function olderActivity() {
    if (!activityCursor || activityLoading.current) return;
    activityLoading.current = true;
    const revision = activityRevision.current;
    setLoadingActivity(true);
    setActivityError('');
    try {
      const page = await readPage('activity', activityCursor);
      if (page.section !== 'activity' || revision !== activityRevision.current)
        return;
      const current = currentSnapshot.current;
      if (!current || page.data.revision !== revision)
        throw new RuntimeFailure('CURSOR_INVALID');
      const next = {
        ...current,
        activity: [...page.data.items.slice().reverse(), ...current.activity],
      };
      currentSnapshot.current = next;
      lastSnapshotJson.current = JSON.stringify(next);
      setSnapshot(next);
      setActivityCursor(page.data.nextCursor);
    } catch (cause) {
      setActivityError(
        userError(safeError(cause), currentSnapshot.current?.debugMode),
      );
      activityRevision.current = '';
      void refreshRef.current?.request(['activity']);
    } finally {
      activityLoading.current = false;
      setLoadingActivity(false);
    }
  }
  useEffect(() => {
    const refresh = new PanelRefresh((sections) => readRef.current(sections));
    refreshRef.current = refresh;
    return subscribeToPanelUpdates(refresh);
  }, []);
  const isFinished = (task: PanelSnapshot['tasks'][number]) =>
    task.state.status === 'COMPLETED' || task.state.status === 'FAILED';
  const tasks = snapshot?.tasks ?? [];
  const [saved, setSaved] = useState<Map<string, string[]>>(new Map());
  const ids = tasks.map((task) => task.id).join(',');
  useEffect(() => {
    if (!ids) return;
    let live = true;
    const keys = ids.split(',').map((id) => 'workspace:' + id);
    const read = () =>
      void chrome.storage.local
        .get(keys)
        .then((data) => {
          if (!live) return;
          const next = new Map<string, string[]>();
          for (const key of keys) {
            const pages = safeParse(WorkspacePagesSchema, data[key]);
            if (pages.success) next.set(key.slice(10), pages.output);
          }
          setSaved(next);
        })
        .catch(() => {});
    const change = (changes: Record<string, unknown>) => {
      if (keys.some((key) => key in changes)) read();
    };
    read();
    chrome.storage.local.onChanged.addListener(change);
    return () => {
      live = false;
      chrome.storage.local.onChanged.removeListener(change);
    };
  }, [ids]);
  const rank = (id: string) => Number(saved.has(id));
  const activeTasks = tasks.filter((task) => !isFinished(task));
  const finishedTasks = tasks
    .filter(isFinished)
    .sort((a, b) => rank(b.id) - rank(a.id) || b.updatedAt - a.updatedAt);
  const taskTab =
    selectedTaskTab ??
    (activeTasks.length === 0 && finishedTasks.length > 0
      ? 'finished'
      : 'active');
  const completedTask = finishedTasks.find(
    (task) => task.id === completedTaskId,
  );
  const connection =
    snapshot?.connection ?? (snapshotError ? 'error' : 'connecting');
  useEffect(() => {
    if (!snapshot) return;
    const previous = previousTasks.current;
    previousTasks.current = snapshot.tasks;
    if (!previous) {
      setTaskTab((selected) => selected ?? taskTab);
      return;
    }
    if (previous === snapshot.tasks) return;
    const alreadyFinished = new Set(
      previous.filter(isFinished).map((task) => task.id),
    );
    if (
      snapshot.tasks.some(
        (task) =>
          task.state.status === 'RUNNING' && alreadyFinished.has(task.id),
      )
    ) {
      setTaskTab('active');
    }
    const completed = snapshot.tasks
      .filter(
        (task) =>
          task.state.status === 'COMPLETED' && !alreadyFinished.has(task.id),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (completed) setCompletedTaskId(completed.id);
  }, [snapshot, taskTab]);
  useEffect(() => {
    if (taskTab !== 'finished' || !finishedTarget) return;
    const button = document.getElementById(`task-summary-${finishedTarget}`);
    button?.focus();
    button?.scrollIntoView({ block: 'nearest' });
    setFinishedTarget(undefined);
  }, [taskTab, finishedTarget]);
  const indexes = useMemo(() => {
    const tabDetails = new Map<number, PanelSnapshot['tabDetails'][number]>();
    const tabsByTask = new Map<string, PanelSnapshot['tabs']>();
    const toolsByTask = new Map<string, PanelSnapshot['tools']>();
    const eventsByTask = new Map<string, PanelSnapshot['activity']>();
    const lastActivityByTask = new Map<string, number>();
    const connectionStatusById = new Map<
      string,
      PanelSnapshot['connections'][number]['status']
    >();
    if (snapshot) {
      for (const detail of snapshot.tabDetails)
        tabDetails.set(detail.tabId, detail);
      for (const member of snapshot.tabs) {
        const list = tabsByTask.get(member.taskId);
        if (list) list.push(member);
        else tabsByTask.set(member.taskId, [member]);
      }
      for (const tool of snapshot.tools) {
        const list = toolsByTask.get(tool.taskId);
        if (list) list.push(tool);
        else toolsByTask.set(tool.taskId, [tool]);
      }
      for (const event of snapshot.activity) {
        if (!event.taskId) continue;
        const list = eventsByTask.get(event.taskId);
        if (list) list.push(event);
        else eventsByTask.set(event.taskId, [event]);
        const previous = lastActivityByTask.get(event.taskId) ?? 0;
        if (event.timestamp > previous)
          lastActivityByTask.set(event.taskId, event.timestamp);
      }
      for (const peer of snapshot.connections) {
        for (const id of peer.owners ?? [])
          connectionStatusById.set(id, peer.status);
        if (peer.connection)
          connectionStatusById.set(peer.connection.connectionId, peer.status);
      }
    }
    return {
      tabDetails,
      tabsByTask,
      toolsByTask,
      eventsByTask,
      lastActivityByTask,
      connectionStatusById,
    };
  }, [snapshot]);
  const renderTask = (task: PanelSnapshot['tasks'][number], compact = false) =>
    snapshot ? (
      <TaskCard
        key={task.id}
        task={task}
        saved={saved.get(task.id)}
        snapshot={snapshot}
        send={send}
        hidden={false}
        activityTotal={activityTotal}
        historyIncomplete={
          Boolean(activityError || activityCursor) ||
          activityTotal >= MAX_TRACE_EVENTS ||
          (!activityRevision.current && activityTotal === 0)
        }
        activityUnavailable={Boolean(activityError)}
        activityMore={
          activityCursor
            ? () => {
                void olderActivity();
              }
            : undefined
        }
        loadingActivity={loadingActivity}
        activityError={activityError}
        debug={snapshot.debugMode}
        now={now}
        compact={compact}
        revealFinished={compact && task.id === finishedTarget}
        indexed={{
          tabDetails: indexes.tabDetails,
          tabs: indexes.tabsByTask.get(task.id) ?? [],
          tools: indexes.toolsByTask.get(task.id) ?? [],
          events: indexes.eventsByTask.get(task.id) ?? [],
          lastActivity: Math.max(
            task.updatedAt,
            indexes.lastActivityByTask.get(task.id) ?? 0,
          ),
          connectionStatus:
            indexes.connectionStatusById.get(task.owner.connectionId) ??
            'disconnected',
        }}
      />
    ) : null;
  return (
    <main data-debug={snapshot?.debugMode ? 'true' : 'false'}>
      {/* The Side Panel is strictly Tasks-only: Chrome provides the title chrome,
          and Settings owns global Gateway, site grants and Adapter management. */}
      <p role="status" class="visually-hidden">
        {t('Gateway:')} {connection}
      </p>
      {snapshotError && (
        <p role="alert">
          {t('Connection refresh:')} {snapshotError}
          <button
            onClick={() =>
              void refreshRef.current?.request(['live', 'activity'])
            }
          >
            {t('Refresh task list')}
          </button>
        </p>
      )}
      {oversized && (
        <History
          recovery
          tasks={[]}
          renderTask={() => null}
          refresh={() => void readRef.current(['live'])}
        />
      )}
      <section
        id="panel-Tasks"
        class="panel-surface"
        role="region"
        aria-label={t('Tasks')}
      >
        <div class="panel-title-row">
          <img src="/logo.svg" width="24" height="24" alt="" />
          <h2>{t('Tasks')}</h2>
          {snapshot?.debugMode && <span class="debug-badge">DEBUG</span>}
          <button
            type="button"
            class="panel-settings"
            aria-label={t('Settings')}
            title={t('Settings')}
            onClick={openSettings}
          >
            <SettingsIcon />
          </button>
        </div>
        <Attention snapshot={snapshot} />
        {tasks.length >= MAX_LIST_ITEMS * 0.9 && (
          <p role="status">
            {tasks.length} {t('of')} {MAX_LIST_ITEMS} {t('task slots used.')}{' '}
            {finishedTasks.length
              ? t('Manage history in Finished to free space.')
              : t('Complete and remove unused tasks to free space.')}
          </p>
        )}
        {completedTask && taskTab === 'active' && (
          <div class="task-notice">
            <p role="status">
              {t('Completed:')} {completedTask.title}
            </p>
            <button
              type="button"
              class="link-button"
              onClick={() => {
                setFinishedTarget(completedTask.id);
                setTaskTab('finished');
                setCompletedTaskId(undefined);
              }}
            >
              {t('View finished task')}
            </button>
          </div>
        )}
        {!snapshot && !snapshotError && (
          <div class="empty-card">
            <p class="empty-copy">{t('Loading workspace…')}</p>
          </div>
        )}
        {snapshot && !tasks.length && (
          <div class="empty-card">
            <h3>{t('No tasks yet.')}</h3>
            <p class="empty-copy">
              {connection === 'connected'
                ? t(
                    'Ask your AI assistant to open a page. You can follow its progress and pause it here.',
                  )
                : snapshot.paired
                  ? t('Open your AI assistant to reconnect.')
                  : t(
                      'Connect your AI assistant in Settings to start a browser task.',
                    )}
            </p>
            {!snapshot.paired && (
              <div class="action-row">
                <button class="primary" onClick={openSettings}>
                  {t('Pair in Settings')}
                </button>
              </div>
            )}
          </div>
        )}
        {!!tasks.length && (
          <>
            <div class="task-tabs" role="tablist" aria-label={t('Task state')}>
              <button
                role="tab"
                id="task-tab-active"
                aria-selected={taskTab === 'active'}
                tabIndex={taskTab === 'active' ? 0 : -1}
                onClick={() => setTaskTab('active')}
                onKeyDown={(event) => {
                  if (
                    event.key !== 'ArrowRight' &&
                    event.key !== 'ArrowLeft' &&
                    event.key !== 'End'
                  )
                    return;
                  event.preventDefault();
                  setTaskTab('finished');
                  document.getElementById('task-tab-finished')?.focus();
                }}
              >
                {t('Active (')}
                {activeTasks.length})
              </button>
              <button
                role="tab"
                id="task-tab-finished"
                aria-selected={taskTab === 'finished'}
                tabIndex={taskTab === 'finished' ? 0 : -1}
                onClick={() => setTaskTab('finished')}
                onKeyDown={(event) => {
                  if (
                    event.key !== 'ArrowRight' &&
                    event.key !== 'ArrowLeft' &&
                    event.key !== 'Home'
                  )
                    return;
                  event.preventDefault();
                  setTaskTab('active');
                  document.getElementById('task-tab-active')?.focus();
                }}
              >
                {t('Finished (')}
                {finishedTasks.length})
              </button>
            </div>
            {taskTab === 'active' && !activeTasks.length && (
              <div class="empty-card">
                <p class="empty-copy">{t('No active tasks.')}</p>
              </div>
            )}
            {taskTab === 'active' &&
              activeTasks
                .sort(
                  (a, b) =>
                    rank(b.id) - rank(a.id) || b.createdAt - a.createdAt,
                )
                .map((task) => renderTask(task))}
            {taskTab === 'finished' && !finishedTasks.length && (
              <div class="empty-card">
                <p class="empty-copy">{t('No finished tasks.')}</p>
              </div>
            )}
            {taskTab === 'finished' && !!finishedTasks.length && !oversized && (
              <History
                tasks={finishedTasks}
                saved={saved}
                renderTask={(task) => renderTask(task, true)}
                refresh={() => void readRef.current(['live'])}
              />
            )}
          </>
        )}
      </section>
    </main>
  );
}

const root = document.getElementById('app');
if (root) watchAppearance(() => render(<Panel />, root));

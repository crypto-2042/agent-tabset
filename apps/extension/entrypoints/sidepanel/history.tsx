import { userError } from '../../ui/recovery.js';
import { countLabel, t } from '../../ui/i18n.js';
import {
  HistoryRequestSchema,
  HistoryResponseSchema,
  parse,
  safeError,
} from '@agent-tabset/protocol';
import type { TaskDto, TaskId } from '@agent-tabset/protocol';
import { agentLabel } from './agent-icon.js';
import { useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { ConfirmButton } from '../../ui/actions.js';

async function historyRequest(input: unknown) {
  const result: unknown = await chrome.runtime.sendMessage(
    parse(HistoryRequestSchema, input),
  );
  return parse(HistoryResponseSchema, result);
}

export function History({
  tasks: allTasks,
  saved,
  renderTask,
  refresh,
  recovery = false,
}: {
  tasks: TaskDto[];
  saved?: Map<string, string[]>;
  renderTask: (task: TaskDto) => ComponentChildren;
  refresh: () => void;
  recovery?: boolean;
}) {
  const [selected, setSelected] = useState<TaskId[]>([]);
  const [closeTabs, setCloseTabs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [managing, setManaging] = useState(false);
  const [query, setQuery] = useState('');
  const [day, setDay] = useState('');
  const [limit, setLimit] = useState(30);
  const text = query.trim().toLowerCase();
  const start = day ? new Date(day + 'T00:00:00') : undefined;
  const end = start
    ? new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)
    : undefined;
  const tasks = allTasks.filter(
    (t) =>
      (!text ||
        (saved?.get(t.id)?.some((page) => new URL(page).host.includes(text)) ??
          false) ||
        t.title.toLowerCase().includes(text) ||
        agentLabel(t).toLowerCase().includes(text)) &&
      (!start ||
        !end ||
        (t.updatedAt >= start.getTime() && t.updatedAt < end.getTime())),
  );
  function filter() {
    setSelected([]);
    setLimit(30);
    setCloseTabs(false);
  }
  const checked = new Set(selected);
  const ids = recovery
    ? selected
    : tasks.filter((t) => checked.has(t.id)).map((t) => t.id);
  function reset() {
    setSelected([]);
    setCloseTabs(false);
    setManaging(false);
  }
  async function run(remove: boolean) {
    setBusy(true);
    setError('');
    try {
      const response = await historyRequest(
        remove
          ? { method: 'history.delete', taskIds: ids, closeTabs }
          : { method: 'history.index' },
      );
      if (!response.ok) {
        setError(userError(response.error, false));
        reset();
        refresh();
        return;
      }
      if (remove) {
        reset();
        refresh();
      } else if (!response.ids.length)
        setError(t('No finished tasks to remove.'));
      else {
        setSelected(response.ids);
        setManaging(true);
      }
    } catch (cause) {
      setError(userError(safeError(cause), false));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div class="history-toolbar">
        {!recovery && (
          <details>
            <summary>
              {t('Filter history (')}
              {tasks.length})
            </summary>
            <label>
              {t('Title or agent')}
              <input
                type="search"
                disabled={busy}
                value={query}
                onInput={(event) => {
                  filter();
                  setQuery(event.currentTarget.value);
                }}
              />
            </label>
            <label>
              {t('Finished on')}
              <input
                type="date"
                disabled={busy}
                value={day}
                onInput={(event) => {
                  filter();
                  setDay(event.currentTarget.value);
                }}
              />
            </label>
            <button
              disabled={busy}
              onClick={() => {
                filter();
                setDay('');
                setQuery('');
              }}
            >
              {t('Clear filters')}
            </button>
          </details>
        )}
        <div class="action-row">
          {!managing ? (
            <button
              onClick={() => (recovery ? void run(false) : setManaging(true))}
              disabled={busy}
            >
              {recovery ? t('Review finished task count') : t('Manage history')}
            </button>
          ) : (
            <>
              {!recovery && (
                <button
                  disabled={busy}
                  onClick={() =>
                    setSelected(
                      ids.length === tasks.length ? [] : tasks.map((t) => t.id),
                    )
                  }
                >
                  {ids.length && ids.length === tasks.length
                    ? t('Deselect all')
                    : tasks.length > limit || text || day
                      ? `${t('Select all')} ${countLabel(tasks.length, 'match')}`
                      : t('Select all')}
                </button>
              )}
              <button disabled={busy} onClick={reset}>
                {t('Cancel')}
              </button>
            </>
          )}
        </div>
      </div>
      {!recovery && !tasks.length && <p>{t('No matching tasks.')}</p>}
      {error && <p role="alert">{error}</p>}
      {managing && (
        <>
          {!recovery && (
            <label class="checkbox-row">
              <input
                type="checkbox"
                checked={closeTabs}
                disabled={busy}
                onChange={(event) => setCloseTabs(event.currentTarget.checked)}
              />
              {t('Also close tabs still in their task groups')}
            </label>
          )}
          <p>
            {ids.length} {t('finished tasks selected.')}{' '}
            {closeTabs
              ? t('Owned tabs will be closed.')
              : t('Pages will stay open.')}{' '}
            {t('Deletion cannot be undone.')}
          </p>
          <ConfirmButton
            tone="ink"
            label={`${t('Delete selected')} (${ids.length})`}
            version={JSON.stringify([ids, closeTabs])}
            disabled={busy || !ids.length}
            onConfirm={() => void run(true)}
          />
        </>
      )}
      {tasks.slice(0, limit).map((task) => (
        <div key={task.id}>
          {managing && (
            <label class="checkbox-row">
              <input
                type="checkbox"
                disabled={busy}
                checked={checked.has(task.id)}
                onChange={(event) =>
                  setSelected(
                    event.currentTarget.checked
                      ? [...ids, task.id]
                      : ids.filter((id) => id !== task.id),
                  )
                }
              />
              {t('Select')} {task.title}
            </label>
          )}
          {renderTask(task)}
        </div>
      ))}
      {tasks.length > limit && (
        <button onClick={() => setLimit(limit + 30)}>
          {t('Show more (')}
          {tasks.length - limit} {t('remaining)')}
        </button>
      )}
    </>
  );
}

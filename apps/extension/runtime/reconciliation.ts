import type { Membership, TaskDto, SessionStore } from '@agent-tabset/protocol';
import type { BrowserTab } from './ports.js';

// The caller owns the serialized commit. Membership may only detach or disappear here.
export function reconcileMembership(
  tasks: TaskDto[],
  session: SessionStore,
  liveById: ReadonlyMap<number, BrowserTab>,
) {
  const ids = new Set(tasks.map((task) => task.id));
  const currentTabsById = new Map<number, Membership>();
  const attachedTasks = new Set<TaskDto['id']>();
  const origins = new Map<number, string>();
  let sessionChanged = false;
  for (const previous of session.tabs) {
    const actual = liveById.get(previous.tabId);
    if (!actual || !ids.has(previous.taskId)) {
      sessionChanged = true;
      continue;
    }
    let member = previous;
    if (previous.membership === 'attached') {
      if (actual.groupId !== previous.groupId) {
        sessionChanged = true;
        member = { ...previous, membership: 'detached' };
      } else {
        attachedTasks.add(previous.taskId);
        if (actual.url) origins.set(previous.tabId, new URL(actual.url).origin);
      }
    }
    currentTabsById.set(member.tabId, member);
  }
  if (sessionChanged) session.tabs = [...currentTabsById.values()];
  const kept = session.tools.filter(
    (tool) =>
      currentTabsById.get(tool.tabId)?.taskId === tool.taskId &&
      origins.get(tool.tabId) === tool.origin,
  );
  if (kept.length !== session.tools.length) {
    session.tools = kept;
    sessionChanged = true;
  }
  return { currentTabsById, attachedTasks, sessionChanged };
}

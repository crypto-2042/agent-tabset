import type {
  AdapterRisk,
  ClientType,
  RuntimeTab,
  SessionStore,
  TaskDto,
  TraceEvent,
} from '@agent-tabset/protocol';
export interface RuntimeRepository {
  loadTasks(): Promise<TaskDto[]>;
  saveTasks(tasks: TaskDto[]): Promise<void>;
  loadSession(): Promise<SessionStore>;
  saveSession(session: SessionStore): Promise<void>;
}
export type BrowserTab = RuntimeTab & {
  navigationPending?: true;
  openerTabId?: number;
  pinned?: true;
};

export interface BrowserWorkspace {
  list(): Promise<BrowserTab[]>;
  open(
    url: string,
    agent: ClientType,
    groupId?: number,
    owner?: string,
  ): Promise<RuntimeTab>;
  close(tabId: number, expectedGroupId?: number): Promise<void>;
  requiresActivation?(risk: AdapterRisk): Promise<boolean>;
  focus(
    tabId: number,
    expectedGroupId: number,
    reason: 'explicit' | AdapterRisk,
    canActivate?: boolean,
  ): Promise<boolean | undefined>;
  watchOpenedTab(source: RuntimeTab): {
    next(): number | undefined;
    stop(): void;
  };
  groupOpenedTab(
    source: RuntimeTab,
    tabId: number,
    mode?: 'follow' | 'group',
  ): Promise<BrowserTab | undefined>;
  hasPermission(url: string): Promise<boolean>;
  // Granted host patterns, read from Chrome so out-of-band revocation is reflected.
  grantedOrigins(): Promise<string[]>;
}
export interface ActivityLog {
  append(event: TraceEvent): Promise<void>;
  list(): Promise<TraceEvent[]>;
}

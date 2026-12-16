import { countLabel, t, watchAppearance } from '../../ui/i18n.js';
import { readLive, readAdapters } from '../../ui/panel-read.js';
import { activeTab, scanPage } from './scan.js';
import type { Scan, ScanTool } from './scan.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import { render } from 'preact';
import {
  WebUrlSchema,
  applicableAdapterTools,
  safeError,
  safeParse,
  toolRisk,
} from '@agent-tabset/protocol';
import type {
  AdapterView,
  AdapterToolDeclaration,
  PanelLiveSnapshot,
  ToolDescriptor,
} from '@agent-tabset/protocol';
import { AgentIcon, agentKind, agentLabel } from '../sidepanel/agent-icon.js';
import '../../ui/style.css';
import './popup.css';

type SourceTab = 'native' | 'adapter';
type Risk = 'READ' | 'WRITE' | 'CONSEQUENTIAL';

interface PopupTool {
  title?: string;
  debugging?: boolean;
  id: string;
  name: string;
  description?: string;
  source: SourceTab;
  risk: Risk;
}

interface PopupAdapterGroup {
  adapterId: string;
  name: string;
  version?: string;
  tools: PopupTool[];
  discovered: boolean;
  record?: AdapterView;
}

type ApplicableAdapter = {
  record: AdapterView;
  tools: AdapterToolDeclaration[];
};

function groupedDeclaredAdapterTools(
  matching: ApplicableAdapter[],
): PopupAdapterGroup[] {
  return matching.map(({ record, tools }) => ({
    adapterId: record.manifest.id,
    name: record.manifest.name,
    version: record.manifest.version,
    discovered: false,
    record,
    tools: record.enabled
      ? tools.map((tool) => {
          const description =
            tool.description ?? record.toolDescriptions?.[tool.name];
          return {
            id: `installed:${record.manifest.id}:${tool.name}`,
            name: tool.name,
            ...(description ? { description } : {}),
            source: 'adapter' as const,
            risk: tool.risk,
          };
        })
      : [],
  }));
}

function groupedDiscoveredAdapterTools(
  tools: ToolDescriptor[],
  matching: ApplicableAdapter[],
): PopupAdapterGroup[] {
  const byId = new Map(matching.map((item) => [item.record.manifest.id, item]));
  const groups = new Map<string, PopupAdapterGroup>();
  for (const tool of tools) {
    if (tool.source !== 'adapter') continue;
    const adapter = byId.get(tool.adapterId);
    if (!adapter) continue;
    const { record } = adapter;
    if (
      !record.enabled ||
      record.revision !== tool.adapterRevision ||
      record.packageDigest !== tool.packageDigest
    )
      continue;
    const declaration = adapter.tools.find((item) => item.name === tool.name);
    if (!declaration) continue;
    const existing = groups.get(tool.adapterId);
    const description =
      tool.description ??
      declaration.description ??
      record.toolDescriptions?.[tool.name];
    const item: PopupTool = {
      id: tool.id,
      name: tool.name,
      ...(description ? { description } : {}),
      source: 'adapter',
      risk: toolRisk(tool),
    };
    if (existing) {
      existing.tools.push(item);
    } else {
      groups.set(tool.adapterId, {
        adapterId: tool.adapterId,
        name: record.manifest.name,
        discovered: true,
        record,
        version: record.manifest.version,
        tools: [item],
      });
    }
  }
  return [...groups.values()];
}

function riskOf(tool: ScanTool): Risk {
  if (tool.annotations?.consequentialHint) return 'CONSEQUENTIAL';
  if (tool.annotations?.readOnlyHint === true) return 'READ';
  return 'WRITE';
}

function riskLabel(risk: Risk): string {
  return risk === 'READ'
    ? t('Read-only')
    : risk === 'WRITE'
      ? t('Write')
      : t('Consequential');
}

function cachedTools(tools: ToolDescriptor[], source: SourceTab): PopupTool[] {
  return tools
    .filter((tool) => tool.source === source)
    .map((tool) => ({
      id: tool.id,
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.annotations?.debugging ? { debugging: true } : {}),
      ...(tool.description ? { description: tool.description } : {}),
      source,
      risk: toolRisk(tool),
    }));
}

function EmptyGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 7.5h16v11H4zM8 7.5V4h8v3.5M8 12h8M8 15h5" />
    </svg>
  );
}

function ToolCard({ tool }: { tool: PopupTool }) {
  const heading = (
    <>
      <strong class="popup-tool-name">
        {tool.name}
        {tool.debugging ? t('· Debug') : ''}
      </strong>
      <span
        class={`popup-risk popup-risk-${tool.risk.toLowerCase()}`}
        title={
          tool.source === 'adapter'
            ? t('Declared by the adapter manifest; not verified')
            : t("Declared by the page's WebMCP annotations; not verified")
        }
      >
        {riskLabel(tool.risk)}
      </span>
    </>
  );
  return (
    <li>
      {tool.description ? (
        <details class="popup-tool-details">
          <summary class="popup-tool-head">{heading}</summary>
          <p class="popup-tool-desc">
            {tool.title && <strong>{tool.title} · </strong>}
            {tool.description}
          </p>
        </details>
      ) : (
        <div class="popup-tool-head">{heading}</div>
      )}
    </li>
  );
}

function EmptyState({
  emptyTitle,
  emptyBody,
  emptyAction,
}: {
  emptyTitle: string;
  emptyBody: string;
  emptyAction?: { label: string; onClick: () => void };
}) {
  return (
    <div class="popup-empty">
      <span class="popup-empty-glyph">
        <EmptyGlyph />
      </span>
      <strong>{emptyTitle}</strong>
      <p>{emptyBody}</p>
      {emptyAction && (
        <button
          class="ghost popup-empty-action"
          type="button"
          onClick={emptyAction.onClick}
        >
          {emptyAction.label}
        </button>
      )}
    </div>
  );
}

function ToolList({
  tools,
  emptyTitle,
  emptyBody,
  emptyAction,
}: {
  tools: PopupTool[];
  emptyTitle: string;
  emptyBody: string;
  emptyAction?: { label: string; onClick: () => void };
}) {
  if (!tools.length)
    return (
      <EmptyState
        emptyTitle={emptyTitle}
        emptyBody={emptyBody}
        {...(emptyAction ? { emptyAction } : {})}
      />
    );
  return (
    <ul class="popup-tools">
      {tools.map((tool) => (
        <ToolCard key={tool.id} tool={tool} />
      ))}
    </ul>
  );
}

function AdapterGroupList({
  groups,
  userScriptsAvailable,
  openAdapterSettings,
  openExtensionDetails,
}: {
  groups: PopupAdapterGroup[];
  userScriptsAvailable: boolean | undefined;
  openAdapterSettings: () => void;
  openExtensionDetails: () => void;
}) {
  return (
    <div class="popup-adapter-groups">
      {groups.map((group) => {
        const disabled = group.record?.enabled === false;
        const failed = group.record?.integrity === 'failed';
        const scriptsBlocked =
          !disabled && !failed && userScriptsAvailable === false;
        return (
          <section
            key={group.adapterId}
            class="popup-adapter-group"
            aria-label={`${t('Adapter')} ${group.name}`}
          >
            <header class="popup-adapter-group-head">
              <div class="popup-adapter-group-title">
                <h2>{group.name}</h2>
                {group.version && (
                  <span class="popup-adapter-version">v{group.version}</span>
                )}
              </div>
              <span class="popup-adapter-count">
                {disabled
                  ? t('Disabled')
                  : `${group.tools.length} ${group.discovered ? t('discovered') : t('declared')}`}
              </span>
            </header>
            {(disabled || failed || scriptsBlocked || !group.discovered) && (
              <div class="popup-adapter-status">
                <p>
                  {disabled
                    ? t('Enable this adapter to use it in a task.')
                    : failed
                      ? t('Adapter integrity check failed.')
                      : scriptsBlocked
                        ? t('Enable Allow User Scripts to use this adapter.')
                        : t('Installed · waiting for task discovery.')}
                </p>
                {(disabled || failed) && (
                  <button
                    class="ghost"
                    type="button"
                    onClick={openAdapterSettings}
                  >
                    {t('Manage adapter')}
                  </button>
                )}
                {scriptsBlocked && (
                  <button
                    class="ghost"
                    type="button"
                    onClick={openExtensionDetails}
                  >
                    {t('Open extension details')}
                  </button>
                )}
              </div>
            )}
            {group.tools.length > 0 && (
              <ul class="popup-tools popup-group-tools">
                {group.tools.map((tool) => (
                  <ToolCard key={tool.id} tool={tool} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

function Popup() {
  const [live, setLive] = useState<PanelLiveSnapshot>();
  const [installedAdapters, setInstalledAdapters] = useState<AdapterView[]>([]);
  const [scan, setScan] = useState<Scan>();
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(true);
  const [source, setSource] = useState<SourceTab>('native');
  const [reload, setReload] = useState(0);
  const [currentTabId, setCurrentTabId] = useState<number>();
  const [currentTabUrl, setCurrentTabUrl] = useState<string>();
  const activeWindowId = useRef<number>();

  useEffect(() => {
    let cancelled = false;
    setError('');
    setRefreshing(true);
    setScan(undefined);

    // Start the worker reads immediately without waiting for activeTab().
    // Reading `adapters` returns static metadata only; no adapter source executes here.
    const livePromise = readLive();
    const adaptersPromise = readAdapters().catch(() => []);
    const tabPromise = activeTab();

    let liveFailed: unknown;
    let scanOk = false;

    const liveDone = livePromise.then(
      (data) => {
        if (!cancelled) setLive(data);
        return { ok: true as const };
      },
      (reason: unknown) => {
        liveFailed = reason;
        return { ok: false as const };
      },
    );

    const adaptersDone = adaptersPromise.then((list) => {
      if (!cancelled) setInstalledAdapters(list);
    });

    const scanDone = tabPromise.then(async (active) => {
      if (cancelled) return { ok: false as const, missingTab: false };
      if (active?.id === undefined) {
        setCurrentTabId(undefined);
        setCurrentTabUrl(undefined);
        return { ok: false as const, missingTab: true };
      }
      activeWindowId.current = active.windowId;
      setCurrentTabId(active.id);
      setCurrentTabUrl(active.url);
      const scanned = await scanPage(active.id);
      if (cancelled) return { ok: false as const, missingTab: false };
      scanOk = scanned.ok;
      setScan(scanned);
      return { ok: true as const, missingTab: false };
    });

    void Promise.all([liveDone, adaptersDone, scanDone])
      .then(([, , scanOutcome]) => {
        if (cancelled) return;
        if (scanOutcome.missingTab) {
          setError(t('No active page to inspect.'));
        } else if (liveFailed !== undefined && !scanOk) {
          setError(safeError(scannerError(liveFailed)).message);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(safeError(cause).message);
      })
      .finally(() => {
        if (!cancelled) setRefreshing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [reload]);

  const owned =
    currentTabId === undefined
      ? undefined
      : live?.tabs.find(
          (tab) => tab.tabId === currentTabId && tab.membership === 'attached',
        );
  const task = live?.tasks.find((item) => item.id === owned?.taskId);
  const currentUrl = safeParse(WebUrlSchema, currentTabUrl);
  const site = currentUrl.success ? new URL(currentUrl.output) : undefined;
  const cached =
    currentTabId === undefined || owned === undefined
      ? []
      : (live?.tools.filter(
          (tool) =>
            tool.tabId === currentTabId &&
            tool.taskId === owned.taskId &&
            tool.origin === site?.origin,
        ) ?? []);
  const nativeCached = cachedTools(cached, 'native');
  const nativeScanned =
    scan?.ok === true && scan.origin === site?.origin && scan.tools.length > 0;
  const native = nativeScanned
    ? scan.tools.map((tool, index) => ({
        id: `page:${index}:${tool.name}`,
        name: tool.name,
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.annotations?.debugging ? { debugging: true } : {}),
        ...(tool.description ? { description: tool.description } : {}),
        source: 'native' as const,
        risk: riskOf(tool),
      }))
    : nativeCached;
  const matchingAdapters = site
    ? installedAdapters.flatMap((record) => {
        const tools = applicableAdapterTools(record.manifest, site);
        return tools.length ? [{ record, tools }] : [];
      })
    : [];
  const discoveredAdapterGroups = groupedDiscoveredAdapterTools(
    cached,
    matchingAdapters,
  );
  const adapterGroups = [
    ...discoveredAdapterGroups,
    ...groupedDeclaredAdapterTools(
      matchingAdapters.filter(
        ({ record }) =>
          !discoveredAdapterGroups.some(
            (group) => group.adapterId === record.manifest.id,
          ),
      ),
    ),
  ];
  const adapterCount = adapterGroups.reduce(
    (sum, group) => sum + group.tools.length,
    0,
  );
  const kind = task ? agentKind(task) : 'unknown';
  const hasData = scan !== undefined || live !== undefined;
  const showSources = native.length > 0 && adapterGroups.length > 0;
  const visibleSource = showSources
    ? source
    : adapterGroups.length > 0
      ? 'adapter'
      : 'native';
  const accessRequired = live?.runtimeAttention.issues.some(
    (issue) =>
      issue.kind === 'permission_required' &&
      issue.taskId === owned?.taskId &&
      issue.tabId === currentTabId &&
      issue.origin === site?.origin,
  );
  const empty = accessRequired
    ? {
        title: t('Site access required'),
        body: t('Review this site’s access on the task card.'),
      }
    : !site && currentTabId !== undefined
      ? {
          title: t('Tools are available on web pages'),
          body: t('Open an HTTP or HTTPS site to inspect its tools.'),
        }
      : scan && !scan.ok
        ? {
            title: t('Could not inspect page'),
            body: t(
              'The page could not be scanned for native WebMCP tools. Open the popup from the page itself so the extension has temporary access to it.',
            ),
          }
        : owned
          ? {
              title: t('No tools discovered yet'),
              body: t(
                'The Task owns this page, but no tools have been discovered. Ask the agent to discover tools; if it failed, check site access in the panel.',
              ),
            }
          : {
              title: t('No native WebMCP tools'),
              body: t(
                'This site exposes no native WebMCP tools and has no matching adapter.',
              ),
            };

  async function openPanel() {
    try {
      const windowId = activeWindowId.current ?? (await activeTab())?.windowId;
      if (windowId !== undefined) await chrome.sidePanel.open({ windowId });
      window.close();
    } catch (cause) {
      setError(safeError(cause).message);
    }
  }

  function openSettingsPage() {
    void chrome.runtime.openOptionsPage().then(
      () => {
        window.close();
      },
      (cause: unknown) => {
        setError(safeError(cause).message);
      },
    );
  }

  function openLocation(url: string) {
    void chrome.tabs.create({ url }).then(
      () => window.close(),
      (cause: unknown) => setError(safeError(cause).message),
    );
  }

  const nativeStatus = !native.length
    ? ''
    : !nativeScanned
      ? refreshing
        ? t('Previously discovered · checking this page…')
        : scan?.ok
          ? t(
              'Previously discovered · no native tools reported on this page now',
            )
          : t('Previously discovered · this page could not be checked')
      : nativeCached.length &&
          native.every((tool) =>
            nativeCached.some((cachedTool) => cachedTool.name === tool.name),
          )
        ? `${native.length} ${t('native tools discovered in this task')}`
        : owned
          ? t(
              'Native tool preview · ask the agent to discover tools for this task',
            )
          : t('Native tool preview · this page is outside a task');

  const refresh = () => setReload((value) => value + 1);
  const switchTab = (next: SourceTab) => {
    setSource(next);
    document.getElementById(`popup-tab-${next}`)?.focus();
  };

  return (
    <main class="popup" aria-busy={refreshing ? 'true' : undefined}>
      <header class="popup-header">
        <div class="popup-brand">
          <h1>tabset</h1>
          {live && (
            <span
              class="popup-connection-dot"
              data-state={live.connection}
              title={`${t('Gateway')}: ${live.connection}`}
              aria-hidden="true"
            />
          )}
        </div>
        <div class="popup-actions">
          <button
            class="popup-icon"
            type="button"
            aria-label={t('Refresh tools')}
            title={t('Refresh tools')}
            disabled={refreshing && !hasData}
            onClick={refresh}
          >
            <svg
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />
            </svg>
          </button>
          <button
            class="popup-icon"
            type="button"
            aria-label={t('Open side panel')}
            title={t('Open side panel')}
            onClick={() => void openPanel()}
          >
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <rect x="3" y="4.5" width="18" height="15" rx="2" />
              <path d="M15 4.5v15M18 8h0M18 11.5h0" />
            </svg>
          </button>
          <button
            class="popup-icon"
            type="button"
            aria-label={t('Settings')}
            title={t('Settings')}
            onClick={openSettingsPage}
          >
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </button>
        </div>
      </header>

      {error && (
        <div class="popup-error" role="alert">
          <strong>{t('Could not inspect this page')}</strong>
          <p>{error}</p>
          <button class="ghost" type="button" onClick={refresh}>
            {t('Retry')}
          </button>
        </div>
      )}

      {!error && !hasData && (
        <div class="popup-loading-block">
          <p class="popup-loading">{t('Scanning page tools…')}</p>
          <div class="popup-skeleton" aria-hidden="true">
            <div class="popup-skeleton-card">
              <span class="popup-skeleton-line popup-skeleton-title" />
              <span class="popup-skeleton-line popup-skeleton-desc" />
            </div>
            <div class="popup-skeleton-card">
              <span class="popup-skeleton-line popup-skeleton-title" />
              <span class="popup-skeleton-line popup-skeleton-desc" />
            </div>
          </div>
        </div>
      )}

      {site && <p class="popup-site">{site.host}</p>}
      {site &&
        !refreshing &&
        !error &&
        (native.length || adapterCount ? (
          <p class="popup-preview">
            {native.length} {t('native ·')} {adapterCount} {t('adapter tools.')}{' '}
            {owned
              ? t('Discovery and site access are required for calls.')
              : t('Ask your agent to open this page in a task.')}
          </p>
        ) : scan?.ok && !owned ? (
          <p class="popup-preview">
            {t(
              'Review installed adapters in Settings or look for a compatible adapter in the Marketplace.',
            )}
          </p>
        ) : null)}

      {owned && (
        <div class="popup-task">
          <span class="popup-agent-tile">
            <AgentIcon kind={kind} />
          </span>
          <div class="popup-task-copy">
            <strong>{task?.title ?? t('Task')}</strong>
            <small>{task ? agentLabel(task) : t('AI agent')}</small>
          </div>
        </div>
      )}

      {accessRequired && (native.length > 0 || adapterGroups.length > 0) && (
        <div class="popup-preview">
          <p>{t('Site access required for this task.')}</p>
          <button
            class="ghost"
            type="button"
            onClick={() => {
              void openPanel();
            }}
          >
            {t('Review access in side panel')}
          </button>
        </div>
      )}
      {showSources && (
        <nav class="popup-tabs" role="tablist" aria-label={t('Tool source')}>
          {(
            [
              ['native', t('Native tools'), native.length],
              ['adapter', t('Adapter tools'), adapterCount],
            ] as const
          ).map(([value, label, count]) => (
            <button
              key={value}
              id={`popup-tab-${value}`}
              role="tab"
              aria-selected={visibleSource === value}
              tabIndex={visibleSource === value ? 0 : -1}
              aria-label={`${label}, ${countLabel(count, 'tool')}`}
              onClick={() => setSource(value)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                  event.preventDefault();
                  switchTab(value === 'native' ? 'adapter' : 'native');
                } else if (event.key === 'Home') {
                  event.preventDefault();
                  switchTab('native');
                } else if (event.key === 'End') {
                  event.preventDefault();
                  switchTab('adapter');
                }
              }}
            >
              <span class="popup-tab-label">{label}</span>
              <span class="popup-tab-count">{count > 99 ? '99+' : count}</span>
            </button>
          ))}
        </nav>
      )}

      {visibleSource === 'native' && nativeStatus && (
        <p class="popup-preview">{nativeStatus}</p>
      )}

      {!error &&
        hasData &&
        (visibleSource === 'adapter' ? (
          <AdapterGroupList
            groups={adapterGroups}
            userScriptsAvailable={live?.userScriptsAvailable}
            openAdapterSettings={() =>
              openLocation(
                chrome.runtime.getURL('options.html#section-adapters'),
              )
            }
            openExtensionDetails={() =>
              openLocation(`chrome://extensions/?id=${chrome.runtime.id}`)
            }
          />
        ) : (
          <ToolList
            tools={native}
            emptyTitle={empty.title}
            emptyBody={empty.body}
            {...(accessRequired
              ? {
                  emptyAction: {
                    label: t('Review access in side panel'),
                    onClick: () => {
                      void openPanel();
                    },
                  },
                }
              : {})}
          />
        ))}
    </main>
  );
}

function scannerError(reason: unknown): Error {
  return reason instanceof Error
    ? reason
    : new Error(t('Could not read the AgentTabset runtime.'));
}

const root = document.getElementById('app');
if (root) watchAppearance(() => render(<Popup />, root));

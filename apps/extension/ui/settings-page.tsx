import { useCatalogs } from './use-catalogs.js';
import { SidePanelIcon } from './side-panel-icon.js';
import { availableUpdates } from '../platform/catalog.js';
import { userError } from './recovery.js';
import { countLabel, t, language, theme } from './i18n.js';
import { openAdapterReview } from '../platform/review-window.js';
import { useAction } from './actions.js';
import type { PanelSend } from './actions.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  safeError,
  safeParse,
  TabActivationSchema,
} from '@agent-tabset/protocol';
import type { AdapterView, PanelLiveSnapshot } from '@agent-tabset/protocol';
import { useLiveSnapshot } from './use-live-snapshot.js';
import { Adapters } from '../entrypoints/sidepanel/adapters.js';
import { readAdapters } from './panel-read.js';
import { connectionLabel, GatewaySettings } from './gateway-settings.js';
import {
  wideSiteOrigins,
  wideSiteLabel,
  SiteAccessGrants,
  MarketplaceDownload,
} from './site-settings.js';

// The settings page is its own document: the Side Panel stays a runtime surface and
// never renders a settings overlay. Everything here is extension-global (pairing,
// site access, adapters, marketplace download, debug mode), so it can be read and
// changed without a Task in scope.
export function SettingsPage() {
  const [hash, setHash] = useState(window.location.hash);
  const sectionNav = useRef<HTMLElement>(null);
  useEffect(() => {
    function onHash() {
      setHash(window.location.hash);
      window.scrollTo(0, 0);
    }
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const [adapters, setAdapters] = useState<AdapterView[]>();
  const [adapterError, setAdapterError] = useState('');
  const adapterRead = useRef(0);
  const lastAdaptersJson = useRef('');
  const loadAdapters = async (): Promise<void> => {
    const request = ++adapterRead.current;
    try {
      const data = await readAdapters();
      if (request !== adapterRead.current) return;
      const nextJson = JSON.stringify(data);
      if (nextJson !== lastAdaptersJson.current) {
        lastAdaptersJson.current = nextJson;
        setAdapters(data);
      }
      setAdapterError('');
    } catch (cause) {
      if (request === adapterRead.current)
        setAdapterError(userError(safeError(cause)));
    }
  };
  const { live, error, send, refreshLive } = useLiveSnapshot({
    onAdaptersDirty: () => {
      void loadAdapters();
    },
  });
  const activePeer = live?.connections[0];
  const gatewaySummary = activePeer
    ? connectionLabel(activePeer)
    : live
      ? t('Not connected')
      : t('Loading…');
  const grantCount = live?.siteGrants.length ?? 0;
  const wideOrigins = wideSiteOrigins(live);
  const siteSummary = !live
    ? t('Loading…')
    : wideOrigins.length
      ? wideSiteLabel(wideOrigins)
      : `${countLabel(grantCount, 'site grant')}`;
  const adaptersNeedingAttention =
    adapters?.filter(
      (adapter) =>
        adapter.enabled &&
        (adapter.integrity === 'failed' ||
          live?.userScriptsAvailable === false),
    ).length ?? 0;
  const adapterSummary =
    adapters === undefined
      ? t('Loading…')
      : adaptersNeedingAttention
        ? `${adaptersNeedingAttention} ${t('need attention')}`
        : `${adapters.length} ${t('installed')}`;
  const themes = { system: t('System'), light: t('Light'), dark: t('Dark') };
  const [saveFailed, setSaveFailed] = useState(false);
  function save(key: 'theme' | 'language', value: string) {
    try {
      localStorage.setItem(key, value);
      setSaveFailed(false);
      window.dispatchEvent(new Event('appearancechange'));
    } catch {
      setSaveFailed(true);
    }
  }
  const version = chrome.runtime.getManifest().version;
  const sections = [
    {
      id: 'gateway',
      icon: 'M9 15l6-6M11 6l2-2a5 5 0 0 1 7 7l-3 3M13 18l-2 2a5 5 0 0 1-7-7l3-3',
      label: t('Gateway'),
      summary: gatewaySummary,
    },
    {
      id: 'appearance',
      icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 3v18a9 9 0 0 0 0-18',
      label: t('Language and theme'),
      summary:
        (language === 'en' ? 'English' : '简体中文') + ' · ' + themes[theme],
    },
    {
      id: 'adapters',
      icon: 'M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v3',
      label: t('Adapters'),
      summary: adapterSummary,
    },
    {
      id: 'site-access',
      icon: 'M12 3l8 3v5q0 6-8 10-8-4-8-10V6zM9 12l2 2 4-5',
      label: t('Site access'),
      summary: siteSummary,
    },
    {
      id: 'debug-mode',
      icon: 'M4 7h5m4 0h7M4 17h10m4 0h2M9 5h4v4H9zM14 15h4v4h-4z',
      label: t('Advanced'),
      summary: live?.debugMode ? t('Debug mode on') : t('Debug mode off'),
    },
    {
      id: 'about',
      icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 11v5M12 8v.2',
      label: t('About'),
      summary: 'v' + version,
    },
  ];
  const active =
    hash === '#section-marketplace'
      ? 'debug-mode'
      : (sections.find((item) => hash === '#section-' + item.id)?.id ??
        'gateway');
  useEffect(() => {
    const nav = sectionNav.current;
    if (!nav) return;
    const revealCurrent = () => {
      const current = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (!current || nav.scrollWidth <= nav.clientWidth) return;
      const navBox = nav.getBoundingClientRect();
      const currentBox = current.getBoundingClientRect();
      const inset = 8;
      if (currentBox.left < navBox.left + inset) {
        nav.scrollLeft += currentBox.left - navBox.left - inset;
      } else if (currentBox.right > navBox.right - inset) {
        nav.scrollLeft += currentBox.right - navBox.right + inset;
      }
    };
    revealCurrent();
    const observer = new ResizeObserver(revealCurrent);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [active]);
  return (
    <main class="settings-page">
      <header class="global-nav">
        <div class="global-nav-row">
          <span class="global-nav-brand">
            <img src="/logo.svg" width="24" height="24" alt="" />
            AgentTabset
          </span>
          <OpenSidePanel />
        </div>
      </header>
      <div class="settings-layout">
        <aside class="settings-sidebar">
          <h1>{t('Settings')}</h1>
          <nav
            ref={sectionNav}
            class="settings-summary"
            aria-label={t('Settings sections')}
          >
            {sections.map((item) => (
              <a
                key={item.id}
                class="settings-stat"
                data-section={item.id}
                href={'#section-' + item.id}
                aria-label={item.label}
                aria-current={active === item.id ? 'page' : undefined}
                aria-description={item.summary}
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d={item.icon} />
                </svg>
                <span class="settings-stat-label">{item.label}</span>
                <span class="settings-stat-value">{item.summary}</span>
              </a>
            ))}
          </nav>
        </aside>
        <div class="settings-body">
          {error && (
            <p role="alert">
              {t('Settings refresh:')} {error}
            </p>
          )}
          {active === 'appearance' && (
            <section
              id="section-appearance"
              aria-label={t('Language and theme')}
            >
              <h2>{t('Language and theme')}</h2>
              <label>
                {t('Language')}
                <select
                  value={language}
                  onChange={(e) => save('language', e.currentTarget.value)}
                >
                  <option value="en" lang="en">
                    English
                  </option>
                  <option value="zh-CN" lang="zh-CN">
                    简体中文
                  </option>
                </select>
              </label>
              <label>
                {t('Theme')}
                <select
                  value={theme}
                  onChange={(e) => save('theme', e.currentTarget.value)}
                >
                  {Object.entries(themes).map(([value, label]) => (
                    <option value={value} key={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {saveFailed && (
                <p role="alert">{t('Could not save your preferences.')}</p>
              )}
            </section>
          )}
          {active === 'about' && (
            <section id="section-about" aria-label={t('About')}>
              <h2>{t('About')}</h2>
              <div class="about-brand">
                <img src="/logo.svg" width="56" height="56" alt="" />
                <div>
                  <strong>AgentTabset</strong>
                  <br />v{version}
                </div>
              </div>
              <p>
                {t(
                  'Each agent task gets a Chrome tab group. Inspect tools in the popup and manage tasks in the side panel.',
                )}
              </p>
              {[
                [t('Project on GitHub'), ''],
                [t('Release notes'), '/releases'],
                [t('Security model'), '/blob/main/docs/SECURITY.md'],
              ].map(([label, path]) => (
                <a
                  key={path}
                  href={'https://github.com/crypto-2042/agent-tabset' + path}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {label}
                  <span aria-hidden="true">↗</span>
                </a>
              ))}
            </section>
          )}
          <SettingsSections
            active={active}
            snapshot={live}
            send={send}
            refreshLive={refreshLive}
            adapters={adapters}
            adapterError={adapterError}
            reloadAdapters={loadAdapters}
          />
        </div>
      </div>
    </main>
  );
}

// The panel is where the runtime lives, so the settings page offers a way back to it.
// The call must come from this click gesture, and a failure is reported rather than
// silently doing nothing.
function OpenSidePanel() {
  const [error, setError] = useState('');
  const windowId = useRef<number>();
  useEffect(() => {
    void chrome.windows
      .getCurrent()
      .then((win) => {
        if (typeof win.id === 'number') windowId.current = win.id;
      })
      .catch(() => {});
  }, []);
  return (
    <>
      {error && <span role="alert">{error}</span>}
      <button
        class="nav-icon-button"
        type="button"
        title={t('Open side panel')}
        aria-label={t('Open side panel')}
        onClick={() => {
          setError('');
          const currentWindow = windowId.current;
          if (currentWindow !== undefined) {
            void chrome.sidePanel
              .open({ windowId: currentWindow })
              .catch(() => setError(t('Open the panel from the toolbar.')));
            return;
          }
          void chrome.tabs
            .query({ active: true, currentWindow: true })
            .then(async (tabs) => {
              const tabId = tabs[0]?.id;
              if (tabId === undefined) {
                setError(t('Open the panel from the toolbar.'));
                return;
              }
              await chrome.sidePanel.open({ tabId });
            })
            .catch(() => setError(t('Open the panel from the toolbar.')));
        }}
      >
        <SidePanelIcon />
      </button>
    </>
  );
}

function TabActivation({
  snapshot,
  send,
}: {
  snapshot: PanelLiveSnapshot | undefined;
  send: PanelSend;
}) {
  const action = useAction(send);
  const [pendingMode, setPendingMode] =
    useState<PanelLiveSnapshot['tabActivation']>();
  const [modeError, setModeError] = useState('');
  const sequence = useRef(0);
  const mode = pendingMode ?? snapshot?.tabActivation ?? 'smart';
  async function changeMode(next: PanelLiveSnapshot['tabActivation']) {
    const request = ++sequence.current;
    setModeError('');
    setPendingMode(next);
    try {
      await send({ method: 'tab_activation.set', mode: next }, (message) => {
        if (request === sequence.current) setModeError(message);
      });
    } finally {
      if (request === sequence.current) setPendingMode(undefined);
    }
  }
  return (
    <section id="section-tab-activation" aria-label={t('Tab activation')}>
      <h2>{t('Tab activation')}</h2>
      <label>
        <input
          type="checkbox"
          role="switch"
          disabled={!snapshot || action.busy}
          checked={snapshot?.aiWindow ?? false}
          onChange={(event) =>
            void action.run({
              method: 'ai_window.set',
              enabled: event.currentTarget.checked,
            })
          }
        />
        {t('Use a separate window for new AI tasks')}
      </label>
      <p>
        {t(
          'Tasks share a window in separate groups. Existing groups stay in place. Manage finished pages in History.',
        )}
      </p>
      {snapshot?.aiWindow && (
        <label>
          <input
            type="checkbox"
            role="switch"
            checked={snapshot.splitWindows}
            disabled={action.busy}
            onChange={(event) =>
              void action.run({
                method: 'split_windows.set',
                enabled: event.currentTarget.checked,
              })
            }
          />
          {t('Separate windows by assistant session')}
        </label>
      )}
      <label>
        {t('When running tools')}
        <select
          disabled={!snapshot}
          aria-busy={pendingMode !== undefined}
          value={mode}
          onChange={(event) => {
            const next = safeParse(
              TabActivationSchema,
              event.currentTarget.value,
            );
            if (next.success) void changeMode(next.output);
          }}
        >
          <option value="smart">{t('Smart')}</option>
          <option value="always">{t('Always activate')}</option>
          <option value="background">{t('Prefer background')}</option>
        </select>
      </label>
      {modeError && <p role="alert">{modeError}</p>}
      <p class="activation-explanation">
        {mode === 'smart'
          ? t(
              'Keep read-only tools in the background. Activate tabs for other tools.',
            )
          : mode === 'always'
            ? t('Activate the target tab for every tool call.')
            : t(
                'Leave the selected tab unchanged. Some tools may require a visible page.',
              )}
      </p>
      <small>
        {t(
          'Only an explicit focus request brings the browser window forward. Sites may open their own tabs.',
        )}
      </small>
      {action.feedback}
    </section>
  );
}

function DebugModeSection({
  snapshot,
  send,
}: {
  snapshot: PanelLiveSnapshot | undefined;
  send: PanelSend;
}) {
  const action = useAction(send);
  const enabled = snapshot?.debugMode ?? false;
  return (
    <section id="section-debug-mode" aria-label={t('Debug mode')}>
      <h2>{t('Debug mode')}</h2>
      <p>
        {t(
          'Show diagnostic details in the side panel and enable local package imports under Adapters. This does not grant site access.',
        )}
      </p>
      <label class="checkbox-row">
        <input
          type="checkbox"
          checked={enabled}
          disabled={action.busy}
          onChange={() => {
            void action.run({ method: 'debug_mode.set', enabled: !enabled });
          }}
        />
        <span>{t('Show developer details')}</span>
      </label>
      {enabled && snapshot && (
        <dl class="debug-facts">
          <dt>AgentTabset</dt>
          <dd>{chrome.runtime.getManifest().version}</dd>
          <dt>Gateway</dt>
          <dd>{snapshot.connection}</dd>
          <dt>userScripts</dt>
          <dd>{String(snapshot.userScriptsAvailable)}</dd>
          <dt>{t('Tasks')}</dt>
          <dd>{snapshot.tasks.length}</dd>
          <dt>{t('Tools')}</dt>
          <dd>{snapshot.tools.length}</dd>
        </dl>
      )}
      {action.feedback}
    </section>
  );
}

function SettingsSections({
  active,
  snapshot,
  send,
  refreshLive,
  adapters,
  adapterError,
  reloadAdapters,
}: {
  snapshot: PanelLiveSnapshot | undefined;
  send: PanelSend;
  refreshLive: () => Promise<void>;
  adapters: AdapterView[] | undefined;
  adapterError: string;
  active: string;
  reloadAdapters: () => Promise<void>;
}) {
  const catalogs = useCatalogs(
    active === 'adapters' ? snapshot?.marketplaces : undefined,
  );
  const adapterSend: PanelSend = async (input, onError) => {
    const ok = await send(input, onError);
    if (ok) void reloadAdapters();
    return ok;
  };
  return (
    <>
      <GatewaySettings
        active={active === 'gateway'}
        snapshot={snapshot}
        send={send}
      />
      {active === 'site-access' && (
        <SiteAccessGrants
          snapshot={snapshot}
          send={send}
          refreshLive={refreshLive}
        />
      )}
      {active === 'adapters' && (
        <section id="section-adapters" aria-label={t('Adapters')}>
          <h2>{t('Adapters')}</h2>
          <p>
            {t(
              'Manage the tools available on matching pages. Changes apply to future calls.',
            )}
          </p>
          {snapshot?.pendingAdapterOffer && (
            <button onClick={() => void openAdapterReview()}>
              {t('Review pending adapter')}
            </button>
          )}
          {catalogs.map(({ origin, catalog }) =>
            availableUpdates(origin, catalog, adapters ?? []).map(
              ({ manifest, version, url }) => (
                <p key={url}>
                  {manifest.name} · {origin} · {manifest.version} → {version}{' '}
                  <button
                    class="ghost"
                    onClick={() => void chrome.tabs.create({ url })}
                  >
                    {t('Review available update')}
                  </button>
                </p>
              ),
            ),
          )}
          {adapterError && <p role="alert">{adapterError}</p>}
          {!adapters && !adapterError && <p>{t('Loading adapters…')}</p>}
          <Adapters
            embedded
            allowLocalImport={snapshot?.debugMode === true}
            adapters={adapters}
            pendingAdapterOffer={undefined}
            adapterOfferReview={undefined}
            userScriptsAvailable={snapshot?.userScriptsAvailable ?? false}
            send={adapterSend}
          />
        </section>
      )}
      {active === 'debug-mode' && (
        <>
          <TabActivation snapshot={snapshot} send={send} />
          <MarketplaceDownload markets={snapshot?.marketplaces} send={send} />
          <DebugModeSection snapshot={snapshot} send={send} />
        </>
      )}
    </>
  );
}

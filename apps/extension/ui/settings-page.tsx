import { countLabel, t, language, theme } from './i18n.js';
import { openAdapterReview } from '../platform/review-window.js';
import { useAction } from './actions.js';
import type { PanelSend } from './actions.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import { safeError } from '@agent-tabset/protocol';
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
        setAdapterError(safeError(cause).message);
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
  const sections = [
    { id: 'gateway', label: t('Gateway'), summary: gatewaySummary },
    {
      id: 'appearance',
      label: t('Language and theme'),
      summary:
        (language === 'en' ? 'English' : '简体中文') + ' · ' + themes[theme],
    },
    { id: 'adapters', label: t('Adapters'), summary: adapterSummary },
    { id: 'site-access', label: t('Site access'), summary: siteSummary },
    ...(live?.marketplace
      ? [
          {
            id: 'marketplace',
            label: t('Marketplace'),
            summary: live.marketplace.downloadEnabled
              ? t('Downloads allowed')
              : t('Downloads off'),
          },
        ]
      : []),
    {
      id: 'debug-mode',
      label: t('Advanced'),
      summary: live?.debugMode ? t('Debug mode on') : t('Debug mode off'),
    },
  ];
  const active =
    sections.find((item) => hash === '#section-' + item.id)?.id ?? 'gateway';
  return (
    <main class="settings-page">
      <header class="global-nav">
        <div class="global-nav-row">
          <span class="global-nav-brand">AgentTabset</span>
          <OpenSidePanel />
        </div>
      </header>
      <div class="settings-layout">
        <aside class="settings-sidebar">
          <h1>{t('Settings')}</h1>
          <nav class="settings-summary" aria-label={t('Settings sections')}>
            {sections.map((item) => (
              <a
                key={item.id}
                class="settings-stat"
                href={'#section-' + item.id}
                aria-label={item.label}
                aria-current={active === item.id ? 'page' : undefined}
                aria-description={item.summary}
              >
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
            <section id="section-appearance">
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
        {t('Open side panel')}
      </button>
    </>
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
          {snapshot?.marketplace?.origin ? (
            <div class="action-row">
              <button
                class="ghost"
                onClick={() => {
                  const origin = snapshot.marketplace?.origin;
                  if (origin) void chrome.tabs.create({ url: origin });
                }}
              >
                {t('Browse WebMCP Marketplace')}
              </button>
            </div>
          ) : (
            snapshot && (
              <small>
                {t('No WebMCP Marketplace origin is configured in this build.')}
              </small>
            )
          )}
          {snapshot?.pendingAdapterOffer && (
            <button onClick={() => void openAdapterReview()}>
              {t('Review pending adapter')}
            </button>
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
      {active === 'marketplace' && (
        <MarketplaceDownload
          marketplace={snapshot?.marketplace}
          send={send}
          refreshLive={refreshLive}
        />
      )}
      {active === 'debug-mode' && (
        <DebugModeSection snapshot={snapshot} send={send} />
      )}
    </>
  );
}

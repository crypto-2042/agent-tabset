import { t } from './i18n.js';
import { Pagination } from './pagination.js';
import { useAction } from './actions.js';
import type { PanelSend } from './actions.js';
import { useState } from 'preact/hooks';
import {
  ALL_SITE_ORIGINS,
  SiteGrantSchema,
  parse,
  siteGrantLabel,
  siteGrantPattern,
} from '@agent-tabset/protocol';
import type { PanelLiveSnapshot, SiteGrant } from '@agent-tabset/protocol';
import { ConfirmButton } from './actions.js';
import { offerPermissionPattern } from '../platform/offer-config.js';
import { SITE_POPUP_PERMISSION } from '../platform/site-popups.js';

export function wideSiteOrigins(live: PanelLiveSnapshot | undefined) {
  return live?.allSitesAccess
    ? ALL_SITE_ORIGINS
    : (live?.wideSiteOrigins ?? []);
}

export function wideSiteLabel(
  origins: ReturnType<typeof wideSiteOrigins>,
): string {
  return origins.length === 2
    ? t('All HTTP and HTTPS sites')
    : origins.includes('https://*/*')
      ? t('All HTTPS sites')
      : t('All HTTP sites');
}

// Controls whether the build's designated marketplace may hand over adapter packages
// for review. Combines a trusted Settings switch (`marketplace_download.set`) with
// Chrome's host permission for the marketplace origin, so stopping downloads takes
// immediate effect even when Chrome granted the marketplace host at install time or via
// All-site access.
export function MarketplaceDownload({
  marketplace,
  send,
  refreshLive,
}: {
  marketplace: PanelLiveSnapshot['marketplace'];
  send: PanelSend;
  refreshLive: () => Promise<void>;
}) {
  const action = useAction(send);
  const [error, setError] = useState('');
  if (!marketplace) return null;
  const { origin, downloadEnabled } = marketplace;
  const pattern = offerPermissionPattern(origin);
  function allow(): void {
    setError('');
    // Request the Chrome host grant from this click gesture in case it was revoked in
    // chrome://extensions, then enable the trusted worker switch.
    void chrome.permissions
      .request({ origins: [pattern] })
      .then(async (granted) => {
        if (!granted) {
          setError(t('Marketplace download access was not granted.'));
          return;
        }
        await action.run({ method: 'marketplace_download.set', enabled: true });
        await refreshLive();
      })
      .catch(() =>
        setError(t('Marketplace download access could not be requested.')),
      );
  }
  function stop(): void {
    setError('');
    void action
      .run({ method: 'marketplace_download.set', enabled: false })
      .then(async () => {
        await chrome.permissions.remove({ origins: [pattern] }).catch(() => {});
        await refreshLive();
      });
  }
  return (
    <section id="section-marketplace" aria-label={t('Marketplace download')}>
      <h2>{t('Marketplace download')}</h2>
      <p>
        {t('Allow packages from')} <strong>{origin}</strong>
        {t(
          '. AgentTabset checks each download and opens a separate review window before installation.',
        )}
      </p>
      {origin.startsWith('http://') && (
        <p class="notice-inline">
          {t('Local loopback development marketplace.')}
        </p>
      )}
      <small>
        {t('Turning downloads off also blocks pending installations.')}
      </small>
      {error && <p role="alert">{error}</p>}
      {action.feedback}
      <div class="action-row">
        {downloadEnabled ? (
          <ConfirmButton
            label={t('Stop marketplace downloads')}
            version={origin}
            tone="ink"
            disabled={action.busy}
            onConfirm={stop}
          />
        ) : (
          <button class="ghost" disabled={action.busy} onClick={allow}>
            {t('Allow downloading packages from this marketplace')}
          </button>
        )}
      </div>
    </section>
  );
}

// Site access managed outside a task. Supports a one-click all-HTTP(S) grant for a
// frictionless CDP-like flow, or narrower host/subdomain grants when preferred.
export function SiteAccessGrants({
  snapshot,
  send,
  refreshLive,
}: {
  snapshot: PanelLiveSnapshot | undefined;
  send: PanelSend;
  refreshLive: () => Promise<void>;
}) {
  const action = useAction(send);
  const [wideBusy, setWideBusy] = useState(false);
  const [allError, setAllError] = useState('');
  const [removedSiteOrigins, setRemovedSiteOrigins] = useState<string[]>([]);
  const [hostname, setHostname] = useState('');
  const [useHttps, setUseHttps] = useState(true);
  const [allowPopups, setAllowPopups] = useState(false);
  const [subdomains, setSubdomains] = useState(false);
  const [error, setError] = useState('');
  const protocol: 'https:' | 'http:' = useHttps ? 'https:' : 'http:';
  const wideOrigins = wideSiteOrigins(snapshot);
  const grants = snapshot?.siteGrants ?? [];
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const needle = query.trim().toLowerCase();
  const matching = grants
    .filter((grant) => siteGrantPattern(grant).includes(needle))
    .sort(
      (a, b) =>
        a.hostname.localeCompare(b.hostname) ||
        siteGrantPattern(a).localeCompare(siteGrantPattern(b)),
    );
  const size = 12;
  const current = Math.min(
    page,
    Math.max(0, Math.ceil(matching.length / size) - 1),
  );
  const offset = current * size;

  function grantAll(): void {
    setAllError('');
    setWideBusy(true);
    // Called directly from the click gesture, before any await, so Chrome accepts
    // the permission request.
    void chrome.permissions
      .request({ origins: [...ALL_SITE_ORIGINS] })
      .then(async (allowed) => {
        if (!allowed) {
          setAllError(
            t(
              'All-site access was not granted. Per-site or per-tab review still works.',
            ),
          );
          return;
        }
        setRemovedSiteOrigins([]);
        await refreshLive();
      })
      .catch(() => setAllError(t('All-site access could not be requested.')))
      .finally(() => setWideBusy(false));
  }

  async function revokeWideAccess(): Promise<void> {
    setAllError('');
    setWideBusy(true);
    try {
      await chrome.permissions.remove({ origins: [...wideOrigins] });
      const remaining = await Promise.all(
        wideOrigins.map((pattern) =>
          chrome.permissions.contains({ origins: [pattern] }),
        ),
      );
      if (remaining.some(Boolean))
        setAllError(
          t(
            'Chrome still reports broad site access. Check AgentTabset’s site access in Chrome.',
          ),
        );
      const individualOrigins = grants.map(siteGrantPattern);
      const retained = await Promise.all(
        individualOrigins.map((pattern) =>
          chrome.permissions.contains({ origins: [pattern] }),
        ),
      );
      setRemovedSiteOrigins(
        individualOrigins.filter((_, index) => !retained[index]),
      );
    } catch {
      setAllError(t('All-site access could not be removed.'));
    } finally {
      await refreshLive();
      setWideBusy(false);
    }
  }

  function restoreIndividualSites(): void {
    setAllError('');
    setWideBusy(true);
    void chrome.permissions
      .request({ origins: removedSiteOrigins })
      .then((allowed) => {
        if (allowed) setRemovedSiteOrigins([]);
        else setAllError(t('The previous sites were not restored.'));
      })
      .catch(() => setAllError(t('The previous sites could not be restored.')))
      .finally(async () => {
        await refreshLive();
        setWideBusy(false);
      });
  }

  // Grants are requested from the click gesture so Chrome sees a genuine user
  // action; the worker then confirms the grant before it is reported.
  function request(): void {
    setError('');
    const candidate = {
      protocol,
      hostname: hostname.trim().toLowerCase(),
      subdomains,
    };
    let grant: SiteGrant;
    try {
      grant = parse(SiteGrantSchema, candidate);
    } catch {
      setError(t('Enter a host name such as example.com.'));
      return;
    }
    void chrome.permissions
      .request({
        origins: [siteGrantPattern(grant)],
        ...(allowPopups ? { permissions: [SITE_POPUP_PERMISSION] } : {}),
      })
      .then(async (allowed) => {
        if (!allowed) {
          setError(t('Site access was not granted.'));
          return;
        }
        if (
          await action.run({ method: 'site.grant_verify', grant, allowPopups })
        ) {
          setHostname('');
          setQuery('');
          setPage(0);
          setAllowPopups(false);
        }
      })
      .catch(() => setError(t('Site access could not be requested.')));
  }

  const perSiteControls = (
    <>
      <details class="site-add">
        <summary>{t('Grant access to a site')}</summary>
        <label>
          {t('Host')}
          <input
            value={hostname}
            placeholder="example.com"
            onInput={(event) => setHostname(event.currentTarget.value)}
          />
        </label>
        <div class="checkbox-group">
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={useHttps}
              onChange={(event) => setUseHttps(event.currentTarget.checked)}
            />
            <span>{t('Use HTTPS (uncheck for HTTP)')}</span>
          </label>
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={subdomains}
              onChange={(event) => setSubdomains(event.currentTarget.checked)}
            />
            <span>{t('Include subdomains')}</span>
          </label>
        </div>
        <small>
          {t('Scope:')}{' '}
          {siteGrantPattern({
            protocol,
            hostname: hostname.trim().toLowerCase() || 'example.com',
            subdomains,
          })}
          {subdomains
            ? t('— this host and its subdomains, all ports.')
            : t('— this host only, all ports.')}{' '}
          {t('Agents can call tools directly, including writes.')}
        </small>
        <label class="checkbox-row">
          <input
            type="checkbox"
            checked={allowPopups}
            onChange={(event) => setAllowPopups(event.currentTarget.checked)}
          />
          {t('Allow pop-ups for this site')}
        </label>
        {error && <p role="alert">{error}</p>}
        <div class="action-row">
          <button
            class="primary"
            disabled={action.busy || !hostname.trim()}
            onClick={request}
          >
            {t('Grant site access')}
          </button>
        </div>
      </details>
      {action.feedback}
      <h3>
        {t('Individual sites (')}
        {grants.length})
      </h3>
      {!!grants.length && (
        <input
          type="search"
          aria-label={t('Search granted sites')}
          placeholder={t('Search by hostname or protocol')}
          value={query}
          onInput={(event) => {
            setQuery(event.currentTarget.value);
            setPage(0);
          }}
        />
      )}
      {!!grants.length && !matching.length && (
        <p>{t('No sites match your search.')}</p>
      )}
      {!grants.length && <p>{t('No site access granted from Settings.')}</p>}
      <Pagination
        total={matching.length}
        offset={offset}
        size={size}
        onPage={setPage}
      />
      {matching.slice(offset, offset + size).map((grant) => (
        <article key={siteGrantPattern(grant)} aria-label={t('Site grant')}>
          <div class="settings-card-row">
            <div class="settings-card-info">
              <p>{siteGrantLabel(grant)}</p>
              <small>
                {grant.protocol === 'https:' ? 'HTTPS' : 'HTTP'}{' '}
                {t('· All ports')}
              </small>
            </div>
            <div class="action-row">
              <ConfirmButton
                label={t('Remove access')}
                version={siteGrantPattern(grant)}
                disabled={action.busy}
                onConfirm={() => {
                  void action.run({ method: 'site.grant_remove', grant });
                }}
              />
            </div>
          </div>
        </article>
      ))}
    </>
  );

  return (
    <section id="section-site-access" aria-label={t('Site access grants')}>
      <h2>{t('Site access')}</h2>
      <p>
        {t(
          'Agents can use tools on allowed sites, including tools that change data.',
        )}
      </p>
      {allError && <p role="alert">{allError}</p>}
      {removedSiteOrigins.length > 0 && (
        <div class="notice-inline">
          <p>{t('Chrome also removed these individual site grants:')}</p>
          <ul>
            {removedSiteOrigins.map((pattern) => (
              <li key={pattern}>{pattern}</li>
            ))}
          </ul>
          <button
            type="button"
            class="ghost"
            disabled={wideBusy}
            onClick={restoreIndividualSites}
          >
            {t('Restore previous sites')}
          </button>
        </div>
      )}
      <details open={wideOrigins.length > 0 || undefined}>
        <summary>
          {wideOrigins.length
            ? `${wideSiteLabel(wideOrigins)} ${t('allowed')}`
            : t('Access to all sites')}
        </summary>
        <p>
          {t(
            'Allowing all sites includes every HTTP and HTTPS host and its subdomains.',
          )}
        </p>
        <div class="action-row">
          {wideOrigins.length > 0 && (
            <ConfirmButton
              label={t('Remove all-site access')}
              version={wideOrigins.join(',')}
              disabled={wideBusy}
              description={t(
                'Chrome may also remove individual site grants for these protocols.',
              )}
              onConfirm={() => {
                void revokeWideAccess();
              }}
            />
          )}
          {wideOrigins.length < 2 && (
            <button
              class="ghost"
              disabled={wideBusy || !snapshot}
              onClick={grantAll}
            >
              {t('Grant all-site access')}
            </button>
          )}
        </div>
      </details>
      {perSiteControls}
    </section>
  );
}

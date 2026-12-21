import { refreshCatalog } from '../platform/catalog.js';
import { Modal } from './modal.js';
import { t } from './i18n.js';
import { Pagination } from './pagination.js';
import { useAction } from './actions.js';
import type { PanelSend } from './actions.js';
import { useState } from 'preact/hooks';
import {
  ALL_SITE_ORIGINS,
  SiteGrantSchema,
  safeParse,
  siteGrantPattern,
} from '@agent-tabset/protocol';
import type { PanelLiveSnapshot } from '@agent-tabset/protocol';
import { ConfirmButton } from './actions.js';
import {
  parseOfferOrigin,
  offerPermissionPattern,
} from '../platform/offer-config.js';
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
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState('');
  const [candidate, setCandidate] = useState('');
  if (!marketplace) return null;
  const { origin, downloadEnabled } = marketplace;
  function allow(value: string) {
    setError('');
    setNotice('');
    let next: string | undefined;
    try {
      next = parseOfferOrigin(value.trim().replace(/\/$/, ''), {
        allowHttp: true,
      });
    } catch {
      next = undefined;
    }
    if (!next) {
      setError(t('Enter an HTTP or HTTPS site origin without a path.'));
      return;
    }
    const selected = next;
    void chrome.permissions
      .request({ origins: [offerPermissionPattern(selected)] })
      .then(async (granted) => {
        if (!granted) {
          setError(t('Marketplace download access was not granted.'));
          return;
        }
        if (
          await action.run({ method: 'marketplace.select', origin: selected })
        ) {
          setCandidate('');
          await refreshLive();
        }
      })
      .catch(() =>
        setError(t('Marketplace download access could not be requested.')),
      );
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
          {t('HTTP downloads can be tampered with in transit.')}
        </p>
      )}
      <label>
        {t('Market address')}
        <input
          type="url"
          list="market-sites"
          placeholder="https://market.example"
          value={candidate}
          onInput={(event) => setCandidate(event.currentTarget.value)}
        />
      </label>
      <datalist id="market-sites">
        {marketplace.choices?.map((site) => (
          <option key={site} value={site} />
        ))}
      </datalist>
      <button
        class="ghost"
        disabled={action.busy || refreshing || !candidate.trim()}
        onClick={() => allow(candidate)}
      >
        {t('Use this market')}
      </button>
      {downloadEnabled && (
        <>
          <p>
            {t(
              'Refresh recommendations and check for adapter updates. Site matching stays local.',
            )}
          </p>
          <button
            class="ghost"
            disabled={refreshing || action.busy}
            onClick={() => {
              setRefreshing(true);
              setNotice('');
              void refreshCatalog(origin)
                .then(
                  (found) =>
                    setNotice(
                      found
                        ? t('Adapter index updated')
                        : t('No active adapters in this index'),
                    ),
                  () => setNotice(t('Could not refresh the adapter index')),
                )
                .finally(() => setRefreshing(false));
            }}
          >
            {t('Refresh adapter index')}
          </button>
          {notice && <p role="status">{notice}</p>}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {action.feedback}
      <div class="action-row">
        {!downloadEnabled && (
          <button
            class="ghost"
            disabled={action.busy}
            onClick={() => allow(origin)}
          >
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
  const [dialog, setDialog] = useState<'site' | 'all'>();
  const [requesting, setRequesting] = useState(false);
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
        setDialog(undefined);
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
  const candidate = safeParse(SiteGrantSchema, {
    protocol,
    hostname: hostname.trim().toLowerCase(),
    subdomains,
  });
  function request(): void {
    setError('');
    if (!candidate.success) {
      setError(t('Enter a host name such as example.com.'));
      return;
    }
    const grant = candidate.output;
    setRequesting(true);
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
          setDialog(undefined);
          setHostname('');
          setQuery('');
          setPage(0);
          setAllowPopups(false);
        }
      })
      .catch(() => setError(t('Site access could not be requested.')))
      .finally(() => setRequesting(false));
  }

  const perSiteControls = (
    <>
      {dialog === 'site' && (
        <Modal
          title={t('Grant access to a site')}
          busy={requesting}
          onClose={() => {
            action.clearFeedback();
            setDialog(undefined);
          }}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!requesting && hostname.trim()) request();
            }}
          >
            <fieldset disabled={requesting}>
              <label>
                {t('Host')}
                <input
                  autoFocus
                  autoComplete="off"
                  spellcheck={false}
                  value={hostname}
                  placeholder="example.com"
                  onInput={(event) => {
                    setError('');
                    setHostname(event.currentTarget.value);
                  }}
                />
              </label>
              <div class="checkbox-group">
                <label class="checkbox-row">
                  <input
                    type="checkbox"
                    checked={useHttps}
                    onChange={(event) =>
                      setUseHttps(event.currentTarget.checked)
                    }
                  />
                  <span>{t('Use HTTPS (uncheck for HTTP)')}</span>
                </label>
                <label class="checkbox-row">
                  <input
                    type="checkbox"
                    checked={subdomains}
                    onChange={(event) =>
                      setSubdomains(event.currentTarget.checked)
                    }
                  />
                  <span>{t('Include subdomains')}</span>
                </label>
              </div>
              <div class="site-scope">
                {candidate.success && (
                  <p>
                    {t('Scope:')}{' '}
                    <code>{siteGrantPattern(candidate.output)}</code>
                  </p>
                )}
                <div class="tag-line">
                  <span class="tag" data-scheme={protocol}>
                    {useHttps ? 'HTTPS' : 'HTTP'}
                  </span>
                  <span class="tag">{t('All ports')}</span>
                  <span class="tag">
                    {subdomains
                      ? t('Includes subdomains')
                      : t('This host only')}
                  </span>
                </div>
                <small>
                  {t('Agents can call tools directly, including writes.')}
                </small>
              </div>
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowPopups}
                  onChange={(event) =>
                    setAllowPopups(event.currentTarget.checked)
                  }
                />
                {t('Allow pop-ups for this site')}
              </label>
              {error && <p role="alert">{error}</p>}
              {action.feedback}
              <div class="action-row">
                <button
                  type="submit"
                  class="primary"
                  disabled={requesting || !hostname.trim()}
                >
                  {t('Grant site access')}
                </button>
              </div>
            </fieldset>
          </form>
        </Modal>
      )}
      {dialog !== 'site' && action.feedback}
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
        <article
          class="site-row"
          key={siteGrantPattern(grant)}
          aria-label={t('Site grant')}
        >
          <div class="settings-card-row">
            <div class="settings-card-info">
              <strong>{grant.hostname}</strong>
              <span class="tag" data-scheme={grant.protocol}>
                {grant.protocol === 'https:' ? 'HTTPS' : 'HTTP'}
              </span>
              <span class="tag">{t('All ports')}</span>
              {grant.subdomains && (
                <span class="tag">{t('Includes subdomains')}</span>
              )}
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
      <div class="action-row site-actions">
        <button
          class="primary"
          aria-haspopup="dialog"
          disabled={!snapshot || wideBusy || action.busy}
          onClick={() => {
            action.clearFeedback();
            setError('');
            setHostname('');
            setUseHttps(true);
            setSubdomains(false);
            setAllowPopups(false);
            setDialog('site');
          }}
        >
          {t('Grant access to a site')}
        </button>
        {wideOrigins.length < 2 && (
          <button
            class="ghost"
            disabled={!snapshot || wideBusy}
            aria-haspopup="dialog"
            onClick={() => {
              setAllError('');
              setDialog('all');
            }}
          >
            {t('Access to all sites')}
          </button>
        )}
      </div>
      {dialog === 'all' && (
        <Modal
          title={t('Access to all sites')}
          busy={wideBusy}
          onClose={() => setDialog(undefined)}
        >
          <p>
            {t(
              'Allowing all sites includes every HTTP and HTTPS host and its subdomains.',
            )}
          </p>
          <p>{t('Agents can call tools directly, including writes.')}</p>
          {allError && <p role="alert">{allError}</p>}
          <button
            class="primary"
            disabled={wideBusy || !snapshot}
            onClick={grantAll}
          >
            {t('Grant all-site access')}
          </button>
        </Modal>
      )}
      {dialog !== 'all' && allError && <p role="alert">{allError}</p>}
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
      {wideOrigins.length > 0 && (
        <div class="notice-inline">
          <strong>
            {wideSiteLabel(wideOrigins)} {t('allowed')}
          </strong>
          <div class="action-row">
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
          </div>
        </div>
      )}
      {perSiteControls}
    </section>
  );
}

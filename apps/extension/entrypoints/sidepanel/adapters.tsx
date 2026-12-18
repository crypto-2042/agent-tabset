import { Modal } from '../../ui/modal.js';
import { countLabel, language, t } from '../../ui/i18n.js';
import { Pagination } from '../../ui/pagination.js';
import { SITE_POPUP_PERMISSION } from '../../platform/site-popups.js';
import { useAction, ConfirmButton } from '../../ui/actions.js';
import type { PanelSend } from '../../ui/actions.js';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  parseAdapterBundle,
  MAX_ADAPTER_PACKAGE_BYTES,
  adapterChanges,
  canonicalJson,
  adapterUpdateBlock,
  adapterDigests,
  adapterPermissionPatterns,
  siteGrantFromPattern,
} from '@agent-tabset/protocol';
import type {
  AdapterManifest,
  AdapterPackage,
  AdapterToolDeclaration,
  AdapterView,
  PanelSnapshot,
} from '@agent-tabset/protocol';

// Where an installation came from. A migrated record shows as unrecorded rather than
// being presented as a marketplace install, and no label claims a verified author.
function provenanceLabel(provenance: AdapterView['provenance']): string {
  if (provenance.kind === 'marketplace')
    return `marketplace ${provenance.origin}${provenance.packagePath}`;
  if (provenance.kind === 'local-import') return t('local file');
  return t('not recorded');
}

function siteHosts(matches: readonly string[]): string[] {
  const hosts: string[] = [];
  for (const pattern of matches) {
    try {
      const host = new URL(pattern).hostname;
      if (host && !hosts.includes(host)) hosts.push(host);
    } catch {
      if (!hosts.includes(pattern)) hosts.push(pattern);
    }
  }
  return hosts;
}

function siteSummary(matches: readonly string[]): string {
  const hosts = siteHosts(matches);
  if (!hosts.length) return t('No sites');
  if (hosts.length <= 2) return hosts.join(', ');
  return `${hosts.slice(0, 2).join(', ')} +${hosts.length - 2}`;
}

type AdapterFilter = 'all' | 'enabled' | 'disabled';

function sameAdapterBaseline(
  left: AdapterView | null | undefined,
  right: AdapterView | null | undefined,
): boolean {
  if (!left || !right) return (left ?? undefined) === (right ?? undefined);
  return (
    left.manifest.id === right.manifest.id &&
    left.revision === right.revision &&
    left.packageDigest === right.packageDigest &&
    left.sourceDigest === right.sourceDigest &&
    left.enabled === right.enabled &&
    left.integrity === right.integrity
  );
}

function ReviewActions({
  manifest,
  update,
  busy,
  changed,
  onInstall,
  onCancel,
}: {
  manifest: AdapterManifest;
  update: boolean;
  busy: boolean;
  changed: boolean;
  onInstall: (patterns: string[], added: string[] | undefined) => void;
  onCancel: () => void;
}) {
  const [existing, setExisting] = useState<string[]>();
  useEffect(() => {
    let current = true;
    const patterns = adapterPermissionPatterns(manifest);
    void Promise.all(
      patterns.map((pattern) =>
        chrome.permissions.contains({ origins: [pattern] }),
      ),
    )
      .then((grants) => {
        if (current) setExisting(patterns.filter((_, index) => grants[index]));
      })
      .catch(() => {
        if (current) setExisting(undefined);
      });
    return () => {
      current = false;
    };
  }, [manifest]);
  const [selected, setSelected] = useState<string[]>([]);
  const sites = adapterPermissionPatterns(manifest).filter(
    (pattern) =>
      siteGrantFromPattern(pattern) &&
      (manifest.schemaVersion !== 1 ||
        !manifest.excludeMatches.includes(pattern)),
  );
  return (
    <>
      <p>
        {t('Can read and change matching pages using your signed-in session.')}
      </p>
      {existing && (
        <details>
          <summary>
            {t('Site grants ·')} {existing.length} {t('existing ·')}{' '}
            {adapterPermissionPatterns(manifest).length - existing.length}{' '}
            {t('new')}
          </summary>
          <small>
            {t('Already granted ·')} {existing.join(', ') || t('None')}
          </small>
          <small>
            {t('New access ·')}{' '}
            {adapterPermissionPatterns(manifest)
              .filter((p) => !existing.includes(p))
              .join(', ') || t('None')}
          </small>
        </details>
      )}
      {sites.length > 0 && (
        <div class="checkbox-group">
          {sites.map((pattern) => (
            <label key={pattern} class="checkbox-row">
              <input
                type="checkbox"
                disabled={busy || changed}
                checked={selected.includes(pattern)}
                onChange={(event) =>
                  setSelected(
                    event.currentTarget.checked
                      ? [...selected, pattern]
                      : selected.filter((site) => site !== pattern),
                  )
                }
              />
              {t('Allow pop-ups and new tabs from')} {pattern}
            </label>
          ))}
          <small>
            {t(
              'Optional. Applies to all paths and ports, including normal browsing.',
            )}
          </small>
        </div>
      )}
      <div class="action-row">
        <button
          class="primary"
          disabled={busy || changed}
          onClick={() =>
            onInstall(
              sites.filter((site) => selected.includes(site)),
              existing &&
                adapterPermissionPatterns(manifest).filter(
                  (p) => !existing.includes(p),
                ),
            )
          }
        >
          {update
            ? t('Update reviewed adapter')
            : t('Install reviewed adapter')}
        </button>
        <button disabled={busy} onClick={onCancel}>
          {t('Cancel adapter review')}
        </button>
      </div>
    </>
  );
}

export function Adapters({
  adapters,
  pendingAdapterOffer,
  adapterOfferReview,
  userScriptsAvailable,
  send: dispatch,
  embedded = false,
  allowLocalImport = false,
  reviewOnly = false,
  onInstalled,
}: {
  adapters: AdapterView[] | undefined;
  pendingAdapterOffer: PanelSnapshot['pendingAdapterOffer'];
  adapterOfferReview: PanelSnapshot['adapterOfferReview'];
  userScriptsAvailable: boolean;
  send: PanelSend;
  embedded?: boolean;
  allowLocalImport?: boolean;
  reviewOnly?: boolean;
  onInstalled?: (grantsVerified: boolean) => void;
}) {
  const action = useAction(dispatch);
  const send = action.run;
  const sendRef = useRef(send);
  sendRef.current = send;
  const autoReviewedOfferId = useRef('');
  const [bundle, setBundle] = useState<File>();
  const [review, setReview] = useState<{
    pack: AdapterPackage;
    sourceDigest: string;
    packageDigest: string;
    before?: AdapterView;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removedSites, setRemovedSites] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<AdapterFilter>('all');
  const pendingOffer = pendingAdapterOffer;
  const offerReview = adapterOfferReview;
  // When the review window opens with a staged marketplace offer, bind the read-only review
  // projection automatically once per offerId so the user lands directly on the full
  // permissions/diff/digest card. Committing still requires an explicit click gesture.
  useEffect(() => {
    const offerId = pendingOffer?.offerId ?? '';
    if (!offerId) {
      autoReviewedOfferId.current = '';
      return;
    }
    if (!reviewOnly || offerReview?.offerId === offerId) return;
    if (autoReviewedOfferId.current === offerId) return;
    autoReviewedOfferId.current = offerId;
    void sendRef.current({ method: 'adapter.offer_review', offerId });
  }, [reviewOnly, pendingOffer?.offerId, offerReview?.offerId]);
  const adaptersById = useMemo(
    () =>
      new Map((adapters ?? []).map((record) => [record.manifest.id, record])),
    [adapters],
  );
  const installedCount = adapters?.length ?? 0;
  const enabledCount = useMemo(
    () => (adapters ?? []).filter((record) => record.enabled).length,
    [adapters],
  );
  const disabledCount = installedCount - enabledCount;
  useEffect(() => {
    if (installedCount < 2) {
      setQuery('');
      setStatusFilter('all');
      setPage(0);
    }
  }, [installedCount]);
  const filteredAdapters = useMemo(() => {
    const list = adapters ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((record) => {
      if (statusFilter === 'enabled' && !record.enabled) return false;
      if (statusFilter === 'disabled' && record.enabled) return false;
      if (!needle) return true;
      const haystacks = [
        record.manifest.name,
        record.manifest.id,
        ...siteHosts(adapterPermissionPatterns(record.manifest)),
        ...record.manifest.tools.map((tool) => tool.name),
      ];
      return haystacks.some((value) => value.toLowerCase().includes(needle));
    });
  }, [adapters, query, statusFilter]);
  const pageSize = 5;
  const currentPage = Math.min(
    page,
    Math.max(0, Math.ceil(filteredAdapters.length / pageSize) - 1),
  );
  const offset = currentPage * pageSize;
  // The worker re-resolves the installation baseline for every snapshot, so a review
  // whose baseline moved away is treated as changed rather than silently updated.
  const offerReviewChanged =
    offerReview !== undefined &&
    !sameAdapterBaseline(
      adaptersById.get(offerReview.manifest.id),
      offerReview.before,
    );
  async function preview() {
    setBusy(true);
    setReview(undefined);
    setError('');
    try {
      if (!bundle || bundle.size > MAX_ADAPTER_PACKAGE_BYTES)
        throw new Error(t('Invalid package size'));
      const pack = parseAdapterBundle(
        new TextDecoder('utf-8', { fatal: true }).decode(
          await bundle.arrayBuffer(),
        ),
      );
      const before = adapters?.find(
        (record) => record.manifest.id === pack.manifest.id,
      );
      setReview({
        pack,
        ...(await adapterDigests(pack)),
        ...(before ? { before } : {}),
      });
    } catch {
      setError(
        t(
          'Invalid adapter package. Select a valid UTF-8 JSON package within the size limits.',
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  const current = review
    ? adaptersById.get(review.pack.manifest.id)
    : undefined;
  const reviewChanged =
    review !== undefined && !sameAdapterBaseline(current, review.before);
  async function install(
    manifest: AdapterManifest,
    popups: string[],
    added: string[] | undefined,
    commit: () => Promise<boolean>,
  ) {
    setBusy(true);
    setError('');
    try {
      // Request both grants in the original click, before any other await.
      const allowed = await chrome.permissions.request({
        origins: adapterPermissionPatterns(manifest),
        ...(popups.length ? { permissions: [SITE_POPUP_PERMISSION] } : {}),
      });
      if (!allowed) {
        setError(
          t(
            'Site access was not granted. No installation or update was requested.',
          ),
        );
        return;
      }
      if (!(await commit())) {
        if (added?.length)
          setError(
            t(
              'Installation was not confirmed. Review any new grants in Settings → Site access:',
            ) + added.join(', '),
          );
        return;
      }
      // Keep the marketplace commit identity-only. Each grant is independently
      // verified by the worker after a successful installation.
      const failed: string[] = [];
      for (const pattern of popups) {
        const grant = siteGrantFromPattern(pattern);
        if (
          !grant ||
          !(await dispatch({
            method: 'site.grant_verify',
            grant,
            allowPopups: true,
          }))
        )
          failed.push(pattern);
      }
      if (failed.length)
        setError(
          `${t('Adapter saved. Could not confirm pop-up access for')} ${failed.join(', ')}${t('. Review site access in Settings.')}`,
        );
      onInstalled?.(failed.length === 0);
    } catch {
      setError(t('Site access could not be granted.'));
    } finally {
      setBusy(false);
    }
  }
  const body = (
    <>
      {action.feedback}
      {!reviewOnly &&
        !userScriptsAvailable &&
        (pendingOffer ??
          offerReview ??
          review ??
          adapters?.some((adapter) => adapter.enabled)) && (
          <div class="notice-inline">
            <p>
              {t(
                'Turn on Allow User Scripts in Chrome to run adapters. You can install them first.',
              )}
            </p>
            <div class="action-row">
              <button
                type="button"
                class="ghost"
                onClick={() => {
                  void chrome.tabs
                    .create({
                      url: `chrome://extensions/?id=${chrome.runtime.id}`,
                    })
                    .catch(() => {});
                }}
              >
                {t('Open extension details')}
              </button>
            </div>
          </div>
        )}
      {allowLocalImport && (
        <details class="adapter-import-box">
          <summary>{t('Import local adapter')}</summary>
          <label>
            {t('Adapter package')}
            <input
              type="file"
              accept=".json"
              disabled={busy}
              onChange={(event) => {
                setBundle(event.currentTarget.files?.[0]);
                setReview(undefined);
              }}
            />
          </label>
          <small>
            {t('Single JSON package containing manifest and source, at most')}{' '}
            {MAX_ADAPTER_PACKAGE_BYTES}{' '}
            {t('bytes. Importing does not execute code.')}
          </small>
          <div class="action-row">
            <button
              class="primary"
              disabled={busy || !bundle}
              onClick={() => {
                void preview();
              }}
            >
              {t('Review adapter')}
            </button>
          </div>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
      {pendingOffer &&
        !review &&
        offerReview?.offerId !== pendingOffer.offerId && (
          <article aria-label={t('Offered adapter')}>
            <h3>{t('Offered by a marketplace page')}</h3>
            <p>
              {pendingOffer.manifest.name} · {pendingOffer.manifest.version}
            </p>
            <p>
              {t('Downloaded from')} {pendingOffer.provenance.origin}
              {pendingOffer.provenance.packagePath}
            </p>
            <small>
              {t(
                'This package was fetched and hashed by AgentTabset. Nothing is installed until you review it. The offer expires at',
              )}{' '}
              {new Date(pendingOffer.expiresAt).toLocaleTimeString(language)}{' '}
              {t('and is discarded if the extension restarts.')}
            </small>
            <div class="action-row">
              <button
                class="primary"
                disabled={busy}
                onClick={() => {
                  void send({
                    method: 'adapter.offer_review',
                    offerId: pendingOffer.offerId,
                  });
                }}
              >
                {t('Review offered adapter')}
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  void send({
                    method: 'adapter.offer_dismiss',
                    offerId: pendingOffer.offerId,
                  });
                }}
              >
                {t('Dismiss offer')}
              </button>
            </div>
          </article>
        )}
      {offerReview && (
        <article
          class="adapter-review"
          aria-label={t('Marketplace adapter review')}
        >
          <small>
            {offerReview.before ? t('Update') : t('New installation')} ·{' '}
            {offerReview.provenance.origin}
          </small>
          <h1>
            {offerReview.manifest.name}{' '}
            <span>
              {offerReview.before &&
                offerReview.before.manifest.version + ' → '}
              {offerReview.manifest.version}
            </span>
          </h1>
          <section class="review-access">
            <h3>{t('Site permissions')}</h3>
            <AdapterScope manifest={offerReview.manifest} />
          </section>
          {offerReview.before && (
            <details>
              <summary>
                {t('Review changes')}
                {adapterChanges(
                  offerReview.before.manifest,
                  offerReview.manifest,
                ).expandedAccess.length
                  ? t('· Expanded access')
                  : ''}
              </summary>
              <UpdateChanges
                before={offerReview.before}
                pack={{
                  manifest: offerReview.manifest,
                  source: offerReview.source,
                }}
                digest={offerReview.sourceDigest}
              />
            </details>
          )}
          <details>
            <summary>
              {t('Declared tools (')}
              {offerReview.manifest.tools.length}) ·{' '}
              {['READ', 'WRITE', 'CONSEQUENTIAL']
                .map((risk) => {
                  const count = offerReview.manifest.tools.filter(
                    (t) => t.risk === risk,
                  ).length;
                  return count
                    ? count +
                        ' ' +
                        (risk === 'READ' ? 'read-only' : risk.toLowerCase())
                    : '';
                })
                .filter(Boolean)
                .join(' · ')}
            </summary>
            <AdapterToolList manifest={offerReview.manifest} />
          </details>
          <details>
            <summary>{t('Package verification & source')}</summary>
            <small>
              {t('Author (declared in the package):')}{' '}
              {offerReview.manifest.author ?? t('Not supplied')}
            </small>
            <small>
              {t('Identity:')} {offerReview.manifest.id}
            </small>
            <small>
              {t('Downloaded from')} {offerReview.provenance.origin}
              {offerReview.provenance.packagePath}
            </small>
            <small>
              {t('Source SHA-256:')} {offerReview.sourceDigest}
            </small>
            <small>
              {t('Package SHA-256:')} {offerReview.packageDigest}
            </small>
            <small>
              {t('Expires')}{' '}
              {new Date(offerReview.expiresAt).toLocaleTimeString(language)}
              {t('. Digests do not verify the publisher.')}
            </small>
            <pre>{offerReview.source}</pre>
          </details>
          {offerReviewChanged && (
            <>
              <p role="alert">
                {t(
                  'The installed adapter changed. Review this offer again before continuing.',
                )}
              </p>
              <div class="action-row">
                <button
                  disabled={busy}
                  onClick={() => {
                    void send({
                      method: 'adapter.offer_review',
                      offerId: offerReview.offerId,
                    });
                  }}
                >
                  {t('Review offer again')}
                </button>
              </div>
            </>
          )}
          <ReviewActions
            key={offerReview.reviewId}
            manifest={offerReview.manifest}
            update={!!offerReview.before}
            busy={busy}
            changed={
              offerReviewChanged ||
              !!adapterUpdateBlock(
                offerReview.before?.manifest,
                offerReview.manifest,
              )
            }
            onInstall={(popups, added) => {
              void install(offerReview.manifest, popups, added, () =>
                send({
                  method: 'adapter.offer_commit',
                  reviewId: offerReview.reviewId,
                  reviewedDigest: offerReview.packageDigest,
                }),
              );
            }}
            onCancel={() => {
              void send({
                method: 'adapter.offer_dismiss',
                offerId: offerReview.offerId,
              });
            }}
          />
        </article>
      )}
      {allowLocalImport && review && (
        <article class="adapter-review" aria-label={t('Adapter review')}>
          {review.before ? (
            <UpdateChanges
              before={review.before}
              pack={review.pack}
              digest={review.sourceDigest}
            />
          ) : (
            <small>{t('New installation')}</small>
          )}
          {reviewChanged && (
            <p role="alert">
              {t(
                'The installed adapter changed. Review this package again before continuing.',
              )}
            </p>
          )}
          <h3>
            {review.pack.manifest.name} · {review.pack.manifest.version}
          </h3>
          <p>{review.pack.manifest.description}</p>
          <p>
            {t('Author (declared in the package):')}{' '}
            {review.pack.manifest.author ?? t('Not supplied')}{' '}
            {t('· Downloaded from: local file')}
          </p>{' '}
          <p>
            {t('Identity:')} {review.pack.manifest.id}
          </p>
          <AdapterScope manifest={review.pack.manifest} />
          <AdapterToolList manifest={review.pack.manifest} />
          <small>
            {t('Source SHA-256:')} {review.sourceDigest}
          </small>
          <small>
            {t('Package SHA-256:')} {review.packageDigest}
          </small>
          <details>
            <summary>{t('Inspect source')}</summary>
            <pre>{review.pack.source}</pre>
          </details>
          <p>
            {t(
              'Only install code you trust. The digest detects changes; it does not establish safety.',
            )}
          </p>
          <ReviewActions
            key={review.packageDigest}
            manifest={review.pack.manifest}
            update={!!review.before}
            busy={busy}
            changed={
              reviewChanged ||
              !!adapterUpdateBlock(
                review.before?.manifest,
                review.pack.manifest,
              )
            }
            onInstall={(popups, added) => {
              void install(review.pack.manifest, popups, added, async () => {
                const ok = await send({
                  method: review.before ? 'adapter.update' : 'adapter.install',
                  package: review.pack,
                  reviewedDigest: review.packageDigest,
                  ...(review.before
                    ? {
                        expected: {
                          revision: review.before.revision,
                          packageDigest: review.before.packageDigest,
                          enabled: review.before.enabled,
                        },
                      }
                    : {}),
                });
                if (ok) setReview(undefined);
                return ok;
              });
            }}
            onCancel={() => setReview(undefined)}
          />
        </article>
      )}
      {!reviewOnly && (
        <>
          {removedSites.length > 0 && (
            <div class="review-access">
              <p>
                {t(
                  'Removed adapter. Shared site and pop-up permissions were kept for',
                )}{' '}
                {removedSites.join(', ')}.
              </p>
              <a href="#section-site-access">
                {t('Review site and pop-up access')}
              </a>
            </div>
          )}
          {adapters && (
            <h3>
              {t('Installed (')}
              {installedCount})
            </h3>
          )}
          {adapters?.length === 0 && <p>{t('No adapters installed.')}</p>}
          {installedCount >= 2 && (
            <div
              class="adapter-toolbar"
              role="search"
              aria-label={t('Filter installed adapters')}
            >
              <input
                type="search"
                aria-label={t('Filter installed adapters')}
                placeholder={t('Filter by name, site, or tool…')}
                value={query}
                onInput={(event) => {
                  setQuery(event.currentTarget.value);
                  setPage(0);
                }}
              />
              <div
                class="task-tabs"
                role="group"
                aria-label={t('Adapter status filter')}
              >
                {(
                  [
                    ['all', `${t('All')} (${installedCount})`],
                    ['enabled', `${t('Enabled')} (${enabledCount})`],
                    ['disabled', `${t('Disabled')} (${disabledCount})`],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={statusFilter === value}
                    onClick={() => {
                      setStatusFilter(value);
                      setPage(0);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {installedCount > 0 && filteredAdapters.length === 0 && (
            <p class="empty-copy">
              {t('No installed adapters match the current filter.')}
            </p>
          )}
          <Pagination
            total={filteredAdapters.length}
            offset={offset}
            size={pageSize}
            onPage={setPage}
          />
          <div class="adapter-list">
            {filteredAdapters
              .slice(offset, offset + pageSize)
              .map((adapter) => (
                <InstalledAdapter
                  key={adapter.manifest.id}
                  adapter={adapter}
                  debug={allowLocalImport}
                  onRemoved={setRemovedSites}
                  send={dispatch}
                />
              ))}
          </div>
        </>
      )}
    </>
  );
  return embedded ? (
    <div class="adapters-embedded">{body}</div>
  ) : (
    <section aria-label={t('Adapters')}>{body}</section>
  );
}

function InstalledAdapter({
  adapter,
  debug,
  onRemoved,
  send: dispatch,
}: {
  adapter: AdapterView;
  debug: boolean;
  onRemoved: (patterns: string[]) => void;
  send: PanelSend;
}) {
  const action = useAction(dispatch);
  const send = action.run;
  const [open, setOpen] = useState(false);
  const { manifest, enabled, integrity } = adapter;
  const sites = siteSummary(adapterPermissionPatterns(manifest));
  return (
    <article
      class="adapter-row"
      data-enabled={enabled}
      data-integrity={integrity}
      aria-label={`${t('Installed')} ${manifest.id}`}
    >
      <button
        type="button"
        class="adapter-open"
        aria-haspopup="dialog"
        aria-label={`${t('Details')} · ${manifest.name}`}
        onClick={() => setOpen(true)}
      >
        <span class="adapter-initial" aria-hidden="true">
          {Array.from(manifest.name.trim())[0]}
        </span>
        <span class="adapter-identity">
          <strong>{manifest.name}</strong>{' '}
          <span class="tag">v{manifest.version}</span>
          {!enabled && <span class="tag">{t('Disabled')}</span>}
          {integrity === 'failed' && (
            <span class="integrity-warning">
              {t('Adapter integrity check failed.')}
            </span>
          )}
          <span class="adapter-sites">{sites}</span>
        </span>
        <span class="tool-total">
          {countLabel(manifest.tools.length, 'tool')}
        </span>
        <span aria-hidden="true">›</span>
      </button>
      {open && (
        <Modal
          title={manifest.name}
          busy={action.busy}
          onClose={() => {
            action.clearFeedback();
            setOpen(false);
          }}
        >
          <div class="adapter-details-body">
            <div class="tag-line">
              <span class="tag">v{manifest.version}</span>
              <span class="tag">{enabled ? t('Enabled') : t('Disabled')}</span>
              <span
                class={integrity === 'failed' ? 'integrity-warning' : 'tag'}
              >
                {t('Integrity:')} {t(integrity)}
              </span>
            </div>
            {manifest.description && <p>{manifest.description}</p>}
            <h4>{t('Site scope')}</h4>
            <AdapterScope manifest={manifest} technical={debug} />
            <h4>
              {t('Tools')} · {manifest.tools.length}
            </h4>
            <AdapterToolList
              manifest={manifest}
              installed={adapter}
              debug={debug}
            />
            <h4>{t('Installation')}</h4>
            <p>
              {t('Author (declared in the package):')}{' '}
              {manifest.author ?? t('Not supplied')} {t('· Downloaded from:')}{' '}
              {provenanceLabel(adapter.provenance)}
            </p>
            {debug && (
              <div class="adapter-digests">
                <small>ID: {manifest.id}</small>
                <small>
                  {t('Source SHA-256:')} {adapter.sourceDigest}
                </small>
                <small>
                  {t('Package SHA-256:')} {adapter.packageDigest}
                </small>
              </div>
            )}
            <p>
              {t(
                'Disable or remove to block future calls. Reload affected pages to stop code already running.',
              )}
            </p>
          </div>
          {action.feedback}
          <footer class="action-row">
            <button
              class="ghost"
              disabled={action.busy}
              onClick={() => {
                void send({
                  method: 'adapter.enable',
                  id: manifest.id,
                  enabled: !enabled,
                });
              }}
            >
              {enabled ? t('Disable') : t('Enable')}
            </button>
            <ConfirmButton
              label={t('Remove')}
              version={`${manifest.id}:${adapter.revision}:${enabled}:${integrity}`}
              tone="ink"
              disabled={action.busy}
              onConfirm={() => {
                void send({ method: 'adapter.remove', id: manifest.id }).then(
                  (ok) => {
                    if (ok) onRemoved(adapterPermissionPatterns(manifest));
                  },
                );
              }}
            />
          </footer>
        </Modal>
      )}
    </article>
  );
}

function AdapterScope({
  manifest,
  technical = true,
}: {
  manifest: AdapterManifest;
  technical?: boolean;
}) {
  return manifest.schemaVersion === 1 ? (
    <>
      <p>
        {t('Sites (all ports):')} {manifest.matches.join(', ')}
      </p>
      <p>
        {t('Excluded:')} {manifest.excludeMatches.join(', ') || t('None')}
      </p>
    </>
  ) : (
    <>
      <p>
        {t('Exact Adapter origin:')} {manifest.origin}
      </p>
      {manifest.schemaVersion === 3 && (
        <>
          {technical && (
            <>
              <p>
                {t('Publisher key ·')}{' '}
                {manifest.publisher?.publicKey ?? t('Unsigned')}
              </p>
              <small>
                {t(
                  'Verify the key independently on first install. A signature alone cannot identify an author.',
                )}
              </small>
            </>
          )}
          <h4>{t('Declared behavior')}</h4>
          <p>
            {['domRead', 'domWrite', 'openTabs', 'storage']
              .filter((key) => Reflect.get(manifest.capabilities, key) === true)
              .map(
                (key) =>
                  ({
                    domRead: t('Read pages'),
                    domWrite: t('Change pages'),
                    openTabs: t('Open tabs'),
                    storage: t('Use storage'),
                  })[key],
              )
              .join(' · ') || t('None')}
          </p>
          <p>
            {t('Network ·')}{' '}
            {manifest.capabilities.network.join(', ') || t('None declared')}
          </p>
          <small>
            {t(
              'These are author claims. User scripts can interact with the page beyond these declarations.',
            )}
          </small>
        </>
      )}
      <p>
        {t('Chrome site access (all ports):')}{' '}
        {adapterPermissionPatterns(manifest).join(', ')}
      </p>
    </>
  );
}

function AdapterToolList({
  manifest,
  installed,
  debug = false,
}: {
  manifest: AdapterManifest;
  installed?: AdapterView;
  debug?: boolean;
}) {
  const tools: AdapterToolDeclaration[] = manifest.tools;
  return (
    <ul class={installed ? 'adapter-tool-list' : undefined}>
      {tools.map((tool) => (
        <li key={tool.name}>
          {installed ? (
            <div class="tool-heading">
              <strong>
                {!debug && 'title' in tool && tool.title
                  ? tool.title
                  : tool.name}
              </strong>
              <span class="tag" data-risk={tool.risk}>
                {debug
                  ? tool.risk
                  : tool.risk === 'READ'
                    ? t('Read-only')
                    : tool.risk === 'WRITE'
                      ? t('Write')
                      : t('Consequential')}
              </span>
            </div>
          ) : (
            <>
              {tool.name} · {tool.risk}
            </>
          )}
          {installed &&
            (tool.description ?? installed.toolDescriptions?.[tool.name]) && (
              <p>
                {tool.description ?? installed.toolDescriptions?.[tool.name]}
              </p>
            )}
          {(!installed || debug) && 'inputSchema' in tool && (
            <details>
              <summary>
                {tool.title ?? tool.name} {t('· Schemas')}
              </summary>
              {!installed && <p>{tool.description}</p>}
              <pre>
                {JSON.stringify(
                  {
                    inputSchema: tool.inputSchema,
                    outputSchema: tool.outputSchema,
                    annotations: tool.annotations,
                  },
                  null,
                  2,
                )}
              </pre>
            </details>
          )}
          {manifest.schemaVersion !== 1 &&
            (!installed || tool.pathMatches !== undefined || debug) &&
            `${installed ? '' : ' · '}${tool.pathMatches ?? t('All pages on this origin')}`}
        </li>
      ))}
    </ul>
  );
}

function UpdateChanges({
  before,
  pack,
  digest,
}: {
  before: AdapterView;
  pack: AdapterPackage;
  digest: string;
}) {
  const changes = adapterChanges(before.manifest, pack.manifest);
  const previous = before.manifest;
  const next = pack.manifest;
  const blocked = adapterUpdateBlock(previous, next);
  const oldKey =
    previous.schemaVersion === 3 ? previous.publisher?.publicKey : undefined;
  const nextKey =
    next.schemaVersion === 3 ? next.publisher?.publicKey : undefined;
  const metadataChanges =
    next.schemaVersion === 3
      ? next.tools
          .filter((t) => {
            const old = previous.tools.find((item) => item.name === t.name);
            return old && canonicalJson(old) !== canonicalJson(t);
          })
          .map((t) => t.name)
      : [];
  const list = (values: string[]) => values.join(', ') || t('None');
  return (
    <section aria-label={t('Adapter update changes')}>
      <h3>
        {t('Update')} {before.manifest.name}
      </h3>
      <p>
        {t('Version:')} {before.manifest.version} → {pack.manifest.version}
      </p>
      <p>
        {t('Current integrity:')} {before.integrity}.{' '}
        {before.enabled ? t('Enabled') : t('Disabled')}{' '}
        {t('state will be preserved.')}
      </p>
      <p>
        {t('Previous source ·')} {provenanceLabel(before.provenance)}
      </p>
      {blocked === 'version' && (
        <p role="alert">{t('Choose a higher adapter version to update.')}</p>
      )}
      {blocked === 'manifest' && (
        <p role="alert">{t('A V3 installation requires a V3 update.')}</p>
      )}
      {blocked === 'publisher' && (
        <p role="alert">
          {t(
            'Publisher key mismatch. This update cannot replace the signed installation.',
          )}
        </p>
      )}
      {oldKey && oldKey === nextKey && <p>{t('Same publisher key')}</p>}
      <small>
        {t('Current source SHA-256:')} {before.sourceDigest}
      </small>
      <small>
        {t('Replacement source SHA-256:')} {digest}
      </small>
      <small>
        {t('Current package SHA-256:')} {before.packageDigest}
      </small>
      {(before.manifest.schemaVersion !== 1 ||
        pack.manifest.schemaVersion !== 1) && (
        <>
          <section aria-label={t('Current adapter scope')}>
            <h4>{t('Current scope')}</h4>
            <AdapterScope manifest={before.manifest} />
          </section>
          <section aria-label={t('Replacement adapter scope')}>
            <h4>{t('Replacement scope')}</h4>
            <AdapterScope manifest={pack.manifest} />
          </section>
        </>
      )}
      {previous.author !== next.author && (
        <p>
          {t('Declared author changed ·')} {previous.author ?? t('Unknown')} →{' '}
          {next.author ?? t('Unknown')}
        </p>
      )}
      {previous.schemaVersion === 3 &&
        next.schemaVersion === 3 &&
        JSON.stringify(previous.capabilities) !==
          JSON.stringify(next.capabilities) && (
          <p>
            {t(
              'Declared capabilities changed. Compare network destinations and page access above.',
            )}
          </p>
        )}
      {metadataChanges.length > 0 && (
        <p>
          {t('Tool definitions changed ·')} {list(metadataChanges)}
        </p>
      )}
      <p>
        {t('Chrome sites added:')} {list(changes.addedSites)}
      </p>
      <p>
        {t('Chrome sites removed:')} {list(changes.removedSites)}
      </p>
      <p>
        {t('Exclusions added:')} {list(changes.addedExclusions)}
      </p>
      <p>
        {t('Exclusions removed:')} {list(changes.removedExclusions)}
      </p>
      <p>
        {t('Expanded execution scope:')} {list(changes.expandedAccess)}
      </p>
      <p>
        {t('Reduced execution scope:')} {list(changes.reducedAccess)}
      </p>
      <ul>
        {changes.tools.map((tool) => (
          <li key={tool.name}>
            {tool.name}: {tool.before} → {tool.after}
          </li>
        ))}
      </ul>
      {changes.paths.length > 0 && (
        <ul aria-label={t('Tool path changes')}>
          {changes.paths.map((tool) => (
            <li key={tool.name}>
              {tool.name}: {tool.before} → {tool.after}
            </li>
          ))}
        </ul>
      )}
      {!changes.tools.length && (
        <p>{t('No declared tool-name or risk changes.')}</p>
      )}
      <small>
        {t(
          'Chrome grants apply to all ports and remain shared across tasks. Removed scopes are not globally revoked. Old page code may need a reload; updating does not execute the replacement.',
        )}
      </small>
    </section>
  );
}

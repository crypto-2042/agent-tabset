import { userError } from '../../ui/recovery.js';
import { t, watchAppearance } from '../../ui/i18n.js';
import { render } from 'preact';
import { useState, useEffect } from 'preact/hooks';
import {
  parse,
  PanelRequestSchema,
  ReviewResponseSchema,
  ReviewReadSchema,
  safeError,
  RuntimeFailure,
} from '@agent-tabset/protocol';
import type { ReviewData } from '@agent-tabset/protocol';
import type { PanelSend } from '../../ui/actions.js';
import { Adapters } from '../sidepanel/adapters.js';
import { offerPermissionPattern } from '../../platform/offer-config.js';
import '../../ui/style.css';

function Review() {
  const [data, setData] = useState<ReviewData>();
  const [error, setError] = useState('');
  const [done, setDone] = useState<'success' | 'warning'>();
  useEffect(() => {
    if (done !== 'success') return;
    const timer = window.setTimeout(() => window.close(), 1500);
    return () => window.clearTimeout(timer);
  }, [done]);
  const [busy, setBusy] = useState(false);
  async function refresh() {
    setError('');
    try {
      const result = parse(
        ReviewResponseSchema,
        await chrome.runtime.sendMessage(
          parse(ReviewReadSchema, { method: 'review.read' }),
        ),
      );
      if (!result.ok) throw new RuntimeFailure(result.error.code);
      if (!result.data) throw new RuntimeFailure('INTERNAL_ERROR');
      setData(result.data);
    } catch (cause) {
      setError(userError(safeError(cause)));
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  const send: PanelSend = async (input, onError) => {
    try {
      const request = parse(PanelRequestSchema, input);
      const result = parse(
        ReviewResponseSchema,
        await chrome.runtime.sendMessage(request),
      );
      if (!result.ok) {
        onError?.(userError(result.error));
        if (request.method === 'adapter.offer_commit') await refresh();
        return false;
      }
      if (request.method === 'adapter.offer_dismiss') window.close();
      if (request.method === 'adapter.offer_review') await refresh();
      return true;
    } catch (cause) {
      onError?.(userError(safeError(cause)));
      return false;
    }
  };
  async function allow(origin: string) {
    setBusy(true);
    setError('');
    try {
      if (
        !(await chrome.permissions.request({
          origins: [offerPermissionPattern(origin)],
        }))
      ) {
        setError(t('Download access was not granted.'));
        return;
      }
      await refresh();
    } catch {
      setError(t('Could not request download access.'));
    } finally {
      setBusy(false);
    }
  }
  const marketplace = data?.marketplace;
  const hasOffer = data?.pendingAdapterOffer ?? data?.adapterOfferReview;
  async function close() {
    if (
      hasOffer &&
      !done &&
      (await send({
        method: 'adapter.offer_dismiss',
        offerId: hasOffer.offerId,
      }))
    )
      return;
    window.close();
  }
  return (
    <main class="review-window">
      <header class="global-nav">
        <div class="global-nav-row">
          <span class="global-nav-brand">AgentTabset</span>
          <button onClick={() => void close()}>{t('Close')}</button>
        </div>
      </header>
      <section class="review-sheet">
        {done && (
          <div role="status" class="review-result">
            <h1>
              {data?.adapterOfferReview?.before
                ? t('Adapter updated')
                : t('Adapter installed')}
            </h1>
            <p>
              {hasOffer?.manifest.name} · {hasOffer?.manifest.version}
            </p>
          </div>
        )}
        {!hasOffer && (
          <h1>
            {marketplace && !marketplace.downloadEnabled
              ? t('Marketplace access')
              : t('Adapter installation')}
          </h1>
        )}
        {error && <p role="alert">{error}</p>}
        {!data && !error && <p>{t('Checking package…')}</p>}
        {data && hasOffer && (
          <Adapters
            embedded
            reviewOnly
            onInstalled={(verified) =>
              setDone(verified ? 'success' : 'warning')
            }
            adapters={data.adapters}
            userScriptsAvailable={data.userScriptsAvailable}
            pendingAdapterOffer={done ? undefined : data.pendingAdapterOffer}
            adapterOfferReview={done ? undefined : data.adapterOfferReview}
            send={send}
          />
        )}
        {data &&
          !hasOffer &&
          !done &&
          (marketplace && !marketplace.downloadEnabled ? (
            <>
              <p>
                {t('Allow AgentTabset to download adapter packages from')}{' '}
                <strong>{marketplace.origin}</strong>{' '}
                {t(
                  'for review. Installation and target site access require your confirmation.',
                )}
              </p>
              <button
                class="primary"
                disabled={busy}
                onClick={() => void allow(marketplace.origin)}
              >
                {t('Allow downloading packages from this marketplace')}
              </button>
            </>
          ) : (
            <p>
              {t(
                'No package is pending. Return to the marketplace and choose Install again.',
              )}
            </p>
          ))}
        {done && !data?.userScriptsAvailable && (
          <p>
            {t(
              'To run this adapter, enable Allow User Scripts in Chrome extension details.',
            )}
          </p>
        )}
      </section>
    </main>
  );
}
const root = document.getElementById('app');
if (root) {
  const show = () => render(<Review key={location.hash} />, root);
  watchAppearance(show);
  window.addEventListener('hashchange', show);
}

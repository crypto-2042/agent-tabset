import { userError } from '../../ui/recovery.js';
import { t } from '../../ui/i18n.js';
import type { PanelSend } from '../../ui/actions.js';
import { useEffect, useState } from 'preact/hooks';
import {
  PanelRequestSchema,
  PanelResponseSchema,
  parse,
  safeError,
  sitePermissionPattern,
} from '@agent-tabset/protocol';
import type { RuntimeIssue, SiteAccessReview } from '@agent-tabset/protocol';
import { SITE_POPUP_PERMISSION } from '../../platform/site-popups.js';
export function SiteAccess({
  issue,
  send,
}: {
  issue: Extract<RuntimeIssue, { kind: 'permission_required' }>;
  send: PanelSend;
}) {
  const [allowPopups, setAllowPopups] = useState(false);
  const [review, setReview] = useState<SiteAccessReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setReview(undefined);
    setError('');
  }, [issue.taskId, issue.tabId, issue.origin]);
  async function prepare() {
    setBusy(true);
    setError('');
    try {
      const raw: unknown = await chrome.runtime.sendMessage(
        parse(PanelRequestSchema, {
          method: 'tab.permission_review',
          taskId: issue.taskId,
          tabId: issue.tabId,
          origin: issue.origin,
        }),
      );
      const response = parse(PanelResponseSchema, raw);
      if (!response.ok) setError(userError(response.error, false));
      else setReview(response.siteAccessReview);
    } catch (cause) {
      setError(userError(safeError(cause), false));
    } finally {
      setBusy(false);
    }
  }
  function grant() {
    if (review?.origin !== issue.origin) return;
    const selected = review;
    setBusy(true);
    setError('');
    void chrome.permissions
      .request({
        origins: [sitePermissionPattern(selected.origin)],
        ...(allowPopups ? { permissions: [SITE_POPUP_PERMISSION] } : {}),
      })
      .then(async (allowed) => {
        if (!allowed) {
          setError(t('Site access was not granted.'));
          return;
        }
        const verified = await send(
          {
            method: 'tab.permission_verify',
            ...selected,
            allowPopups,
          },
          setError,
        );
        setReview(undefined);
        if (!verified)
          setError(
            t(
              'Review the current task and tab before continuing. No tool was executed.',
            ),
          );
      })
      .catch(() =>
        setError(
          t('Site access could not be granted. Review the current tab again.'),
        ),
      )
      .finally(() => setBusy(false));
  }
  return (
    <section aria-label={`${t('Site access')} ${issue.tabId}`}>
      <p>
        {t('Site access required:')} {issue.origin}
      </p>
      {error && <p role="alert">{error}</p>}
      {!review ? (
        <button
          class="primary"
          disabled={busy}
          onClick={() => {
            setAllowPopups(false);
            void prepare();
          }}
        >
          {t('Review site access')}
        </button>
      ) : (
        <>
          <small>
            {t('Agents can call tools directly, including writes, on')}{' '}
            {sitePermissionPattern(review.origin)}{' '}
            {t('across all ports. If this tab changes, review again.')}
          </small>
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={allowPopups}
              onChange={(event) => setAllowPopups(event.currentTarget.checked)}
            />
            {t('Allow pop-ups for this site')}
          </label>
          <div class="action-row">
            <button class="primary" disabled={busy} onClick={grant}>
              {t('Grant reviewed site access')}
            </button>
            <button disabled={busy} onClick={() => setReview(undefined)}>
              {t('Cancel site review')}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

import { countLabel, t } from '../../ui/i18n.js';
import { openAdapterReview } from '../../platform/review-window.js';
import type { PanelSnapshot, RuntimeIssue } from '@agent-tabset/protocol';

function openExtensionDetails() {
  void chrome.tabs
    .create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })
    .catch(() => {});
}

// The panel has one runtime view (Tasks). Adapter issues open extension details
// or Settings instead of rendering settings UI inside the Side Panel.
export function Attention({
  snapshot,
}: {
  snapshot: PanelSnapshot | undefined;
}) {
  // Task-scoped site access issues already appear on the affected task card.
  // Keep only global Adapter health issues here.
  const issues = (snapshot?.runtimeAttention.issues ?? []).filter(
    (issue) =>
      issue.kind === 'adapter_integrity' ||
      issue.kind === 'user_scripts_unavailable',
  );
  function description(issue: RuntimeIssue): string {
    switch (issue.kind) {
      case 'permission_required':
        return `${t('Site access required for')} ${issue.origin}${t('. Review access on the task card.')}`;
      case 'adapter_integrity':
        return `${t('Adapter')} ${issue.adapterId} ${t('failed integrity verification. Review its installation before using it.')}`;
      case 'user_scripts_unavailable':
        return t(
          'An enabled Adapter needs Allow User Scripts enabled in Chrome extension details.',
        );
    }
  }
  const pendingOffer = snapshot?.pendingAdapterOffer;
  return (
    <>
      {pendingOffer && (
        <section
          class="runtime-issues"
          aria-label={t('Pending marketplace adapter')}
        >
          <p>
            {t('Marketplace adapter ready for review:')}{' '}
            {pendingOffer.manifest.name} · {pendingOffer.manifest.version}
          </p>
          <button
            onClick={() => {
              void openAdapterReview();
            }}
          >
            {t('Review adapter')}
          </button>
        </section>
      )}
      {snapshot && !snapshot.runtimeAttention.available && (
        <p role="status">{t('Runtime attention is unavailable.')}</p>
      )}
      {!!issues.length && (
        <section class="runtime-issues" aria-label={t('Runtime issues')}>
          <details>
            <summary>
              {countLabel(issues.length, 'verified runtime issue')}
            </summary>
            <ul>
              {issues.map((issue) => (
                <li key={JSON.stringify(issue)}>
                  <p>{description(issue)}</p>
                  {issue.kind === 'user_scripts_unavailable' ? (
                    <button type="button" onClick={openExtensionDetails}>
                      {t('Open extension details')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        void chrome.runtime.openOptionsPage();
                      }}
                    >
                      {t('Open Settings')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </details>
        </section>
      )}
    </>
  );
}

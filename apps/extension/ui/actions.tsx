import { t } from './i18n.js';
import { useEffect, useRef, useState } from 'preact/hooks';

export type PanelSend = (
  input: unknown,
  onError?: (message: string) => void,
) => Promise<boolean>;

// Feedback belongs to the control that initiated the request, never snapshot polling.
export function useAction(send: PanelSend) {
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    if (!feedback?.ok) return;
    const timer = setTimeout(() => setFeedback(undefined), 3200);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function run(input: unknown): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setFeedback(undefined);
    let error = t(
      'The operation failed. Review the current state before retrying.',
    );
    try {
      const ok = await send(input, (message) => {
        error = message;
      });
      const method: unknown =
        typeof input === 'object' && input !== null
          ? Reflect.get(input, 'method')
          : undefined;
      // The review window already shows the package or the final installation result.
      if (
        ok &&
        typeof method === 'string' &&
        method.startsWith('adapter.offer_')
      )
        return true;
      const labels: Record<string, string> = {
        'task.control': t('Task operation'),
        'task.delete': t('Delete task'),
        'tab.control': t('Tab operation'),
        'gateway.remove': t('Remove pairing'),
        'gateway.reconnect': t('Reconnect Gateway'),
        'panel.configure': t('Pair Gateway'),
        'debug_mode.set': t('Debug mode'),
        'site.grant_verify': t('Site access'),
        'site.grant_remove': t('Remove site access'),
        'adapter.install': t('Install Adapter'),
        'adapter.update': t('Update Adapter'),
        'adapter.enable': t('Change Adapter status'),
        'adapter.remove': t('Remove Adapter'),
        'adapter.offer_review': t('Review offer'),
        'adapter.offer_commit': t('Install offered adapter'),
        'adapter.offer_dismiss': t('Dismiss offer'),
      };
      const label =
        typeof method === 'string'
          ? (labels[method] ?? t('Operation'))
          : t('Operation');
      const successes: Record<string, string> = {
        'panel.configure': t('Gateway paired'),
        'site.grant_verify': t('Site access granted'),
        'site.grant_remove': t('Site access removed'),
        'ai_window.set': t('Settings saved'),
        'tab_activation.set': t('Settings saved'),
        'debug_mode.set': t('Settings saved'),
        'marketplace_download.set': t('Settings saved'),
      };
      const success =
        typeof method === 'string' ? successes[method] : undefined;
      setFeedback({
        ok,
        text: ok ? (success ?? t('Done.')) : `${label}: ${error}`,
      });
      return ok;
    } catch {
      setFeedback({ ok: false, text: error });
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return {
    run,
    busy,
    clearFeedback: () => setFeedback(undefined),
    feedback: (
      <>
        {busy && <p role="status">{t('Working…')}</p>}
        {feedback?.ok && (
          <div class="success-toast" role="status">
            <span aria-hidden="true">✓</span>
            {feedback.text}
          </div>
        )}
        {feedback && !feedback.ok && (
          <div class="action-feedback">
            <p role="alert">{feedback.text}</p>
            <button
              type="button"
              aria-label={t('Dismiss result')}
              onClick={() => setFeedback(undefined)}
            >
              ×
            </button>
          </div>
        )}
      </>
    ),
  };
}

// `tone` selects the resting grammar from docs/design/DESIGN.md: a pearl capsule by
// default, the filled Action Blue primary for the committing action, and the ink
// utility rectangle for a destructive one. The armed state is always the filled
// accent, because a three-second confirmation is the last stop before the commit.
export function ConfirmButton({
  label,
  version,
  disabled = false,
  description,
  tone,
  onConfirm,
}: {
  label: string;
  version: string;
  disabled?: boolean;
  description?: string;
  tone?: 'primary' | 'ink';
  onConfirm: () => void;
}) {
  const [review, setReview] = useState<{ version: string; until: number }>();
  useEffect(() => {
    setReview(undefined);
  }, [version, disabled]);
  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(
      () => setReview(undefined),
      Math.max(0, review.until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [review]);
  const armed = review?.version === version && review.until > Date.now();
  return (
    <>
      <button
        class={tone}
        data-armed={armed ? 'true' : 'false'}
        disabled={disabled}
        onClick={() => {
          if (review?.version === version && review.until > Date.now()) {
            setReview(undefined);
            onConfirm();
          } else setReview({ version, until: Date.now() + 3000 });
        }}
      >
        {armed ? `${t('Confirm')} ${label.toLowerCase()}` : label}
      </button>
      {armed && description && (
        <small class="confirmation-description">{description}</small>
      )}
    </>
  );
}

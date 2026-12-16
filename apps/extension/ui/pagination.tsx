import { t } from './i18n.js';
export function Pagination({
  total,
  offset,
  size,
  onPage,
}: {
  total: number;
  offset: number;
  size: number;
  onPage: (page: number) => void;
}) {
  if (total <= size) return null;
  const page = offset / size;
  return (
    <div class="action-row settings-pages">
      <small>
        {offset + 1}–{Math.min(offset + size, total)} {t('of')} {total}
      </small>
      <button disabled={!offset} onClick={() => onPage(page - 1)}>
        {t('Previous')}
      </button>
      <button
        disabled={offset + size >= total}
        onClick={() => onPage(page + 1)}
      >
        {t('Next')}
      </button>
    </div>
  );
}

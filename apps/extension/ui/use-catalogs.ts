import { useEffect, useState } from 'preact/hooks';
import type { Catalog, PanelLiveSnapshot } from '@agent-tabset/protocol';
import { readCatalog } from '../platform/catalog.js';

export function useCatalogs(markets: PanelLiveSnapshot['marketplaces']) {
  const [catalogs, setCatalogs] = useState(new Map<string, Catalog>());
  const origins =
    markets
      ?.filter((site) => site.downloadEnabled)
      .map((site) => site.origin) ?? [];
  // Unrelated task changes also replace the snapshot. Only reload if the list changes.
  const key = origins.join('\n');
  useEffect(() => {
    let active = true;
    const next = new Map<string, Catalog>();
    void Promise.all(
      origins.map(async (origin) => {
        const catalog = await readCatalog(origin).catch(() => undefined);
        if (catalog) next.set(origin, catalog);
      }),
    ).then(() => {
      if (active) setCatalogs(next);
    });
    return () => {
      active = false;
    };
  }, [key]);
  return origins.flatMap((origin) => {
    const catalog = catalogs.get(origin);
    return catalog ? [{ origin, catalog }] : [];
  });
}

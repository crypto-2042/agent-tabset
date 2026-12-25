import {
  CatalogSchema,
  compareAdapterVersions,
  parse,
  safeParse,
} from '@agent-tabset/protocol';
import type { AdapterView, Catalog } from '@agent-tabset/protocol';

export function matches(catalog: Catalog, host: string) {
  return catalog.entries
    .filter(
      (item) =>
        item.kind === 'adapter' &&
        item.status === 'active' &&
        item.detailPath.startsWith('/adapters/') &&
        item.domains.includes(host),
    )
    .slice(0, 3);
}

export async function readCatalog(origin: string) {
  const key = 'catalog:' + origin;
  const result = safeParse(
    CatalogSchema,
    (await chrome.storage.local.get(key))[key],
  );
  return result.success ? result.output : undefined;
}

export async function refreshCatalog(origin: string) {
  const response = await fetch(origin + '/catalog/v1/index.json', {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok || !response.body) throw new Error('Catalog unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 2_000_000) throw new Error('Catalog too large');
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  const catalog = parse(CatalogSchema, JSON.parse(text + decoder.decode()));
  await chrome.storage.local.set({ ['catalog:' + origin]: catalog });
  return catalog;
}

export function availableUpdates(
  origin: string,
  catalog: Catalog,
  adapters: AdapterView[],
) {
  return adapters.flatMap(({ manifest, provenance }) => {
    if (provenance.kind === 'marketplace' && provenance.origin !== origin)
      return [];
    const entry = catalog.entries.find(
      (item) =>
        item.kind === 'adapter' &&
        item.status === 'active' &&
        item.detailPath === '/adapters/' + manifest.id + '/',
    );
    const version = entry?.detail?.recommendedVersion;
    if (
      !entry ||
      !version ||
      compareAdapterVersions(version, manifest.version) <= 0
    )
      return [];
    return [{ manifest, version, url: origin + entry.detailPath }];
  });
}

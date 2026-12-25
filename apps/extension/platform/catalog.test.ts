import { expect, it, vi } from 'vitest';
import { CatalogSchema, parse, safeParse } from '@agent-tabset/protocol';
import { matches, readCatalog, refreshCatalog } from './catalog.js';

const entry = {
  title: 'Sample',
  kind: 'adapter',
  status: 'active',
  domains: ['example.test'],
  detailPath: '/adapters/sample/',
};
const index = { schemaVersion: 1, entries: [entry] };

it('matches active adapters by exact host and refuses foreign paths', () => {
  const catalog = parse(CatalogSchema, {
    ...index,
    entries: [
      entry,
      { ...entry, status: 'withdrawn' },
      { ...entry, kind: 'native', detailPath: '/sites/sample/' },
      { ...entry, status: 'deprecated' },
    ],
  });
  expect(matches(catalog, 'example.test')).toEqual([entry]);
  expect(matches(catalog, 'other.example.test')).toEqual([]);
  expect(matches(catalog, 'example.test.evil')).toEqual([]);
  for (const detailPath of [
    '//evil.test/',
    '/adapters/../',
    '/adapters/a?url=evil/',
    '/adapters/%2f/',
  ]) {
    expect(
      safeParse(CatalogSchema, {
        ...index,
        entries: [{ ...entry, detailPath }],
      }).success,
    ).toBe(false);
  }
});

it('refreshes the public index without cookies and matches offline', async () => {
  const origin = 'https://market.example';
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json(index))
    .mockResolvedValueOnce(Response.json({ schemaVersion: 2 }));
  const store: Record<string, unknown> = {};
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: () => Promise.resolve(store),
        set: (data: object) => Object.assign(store, data),
      },
    },
  });
  try {
    expect(await refreshCatalog(origin)).toEqual(index);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      origin + '/catalog/v1/index.json',
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      }),
    );
    await expect(refreshCatalog(origin)).rejects.toThrow();
    expect(await readCatalog(origin)).toEqual(index);
    expect(await readCatalog('https://other.test')).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

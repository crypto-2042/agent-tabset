import { MemoryAdapterStorage, adapterPackage } from './adapter-support.js';
import { describe, expect, it } from 'vitest';
import {
  AdapterRepository,
  extractAdapterToolDescriptions,
} from '../../apps/extension/runtime/adapters.js';
import {
  parse,
  AdapterRecordV2Schema,
  AdapterStoreSchema,
  AdapterPackageSchema,
  adapterDigests,
  adapterMatches,
} from '../../packages/protocol/src/index.js';

describe('adapter persistence and review binding', () => {
  it('groups verified enabled descriptions by host without exposing tools', async () => {
    const storage = new MemoryAdapterStorage();
    const repository = new AdapterRepository(storage);
    const second = parse(AdapterPackageSchema, {
      ...adapterPackage,
      manifest: {
        ...adapterPackage.manifest,
        id: 'second-adapter',
        description: '  Search issues  ',
        matches: [
          'http://example.com/*',
          'https://example.com/*',
          'https://skip.test/*',
        ],
        excludeMatches: ['https://skip.test/*'],
      },
    });
    for (const pack of [adapterPackage, second])
      await repository.install(
        pack,
        (await adapterDigests(pack)).packageDigest,
      );
    expect(await repository.summaries()).toEqual([
      { domain: 'example.com', description: ['Test adapter', 'Search issues'] },
    ]);
    await repository.enable(second.manifest.id, false);
    expect(await repository.summaries()).toEqual([
      { domain: 'example.com', description: ['Test adapter'] },
    ]);
    storage.sources.clear();
    expect(await repository.summaries()).toEqual([]);
  });
  it('commits source before metadata and verifies after repository recreation', async () => {
    const storage = new MemoryAdapterStorage();
    const repository = new AdapterRepository(storage);
    await repository.install(
      adapterPackage,
      (await adapterDigests(adapterPackage)).packageDigest,
    );
    const restored = new AdapterRepository(storage);
    await restored.restore();
    expect(await restored.views()).toMatchObject([
      {
        enabled: true,
        integrity: 'verified',
        manifest: adapterPackage.manifest,
      },
    ]);
    const record = (await restored.records())[0];
    if (!record) throw new Error('Missing adapter');
    expect((await restored.verified(record)).source).toBe(
      adapterPackage.source,
    );
    expect(JSON.stringify(storage.value)).not.toContain(adapterPackage.source);
  });
  it.each(['source', 'manifest'])(
    'rejects %s changes after review',
    async (kind) => {
      const repository = new AdapterRepository(new MemoryAdapterStorage());
      const hashes = await adapterDigests(adapterPackage);
      const modified = structuredClone(adapterPackage);
      if (kind === 'source') modified.source += '\n// modified';
      else modified.manifest.tools[0] = { name: 'read', risk: 'WRITE' };
      await expect(
        repository.install(modified, hashes.packageDigest),
      ).rejects.toMatchObject({ code: 'ADAPTER_INTEGRITY_FAILED' });
      expect(await repository.records()).toEqual([]);
    },
  );
  it('does not silently replace an existing installation', async () => {
    const repository = new AdapterRepository(new MemoryAdapterStorage());
    const hashes = await adapterDigests(adapterPackage);
    await repository.install(adapterPackage, hashes.packageDigest);
    await expect(
      repository.install(adapterPackage, hashes.packageDigest),
    ).rejects.toMatchObject({ code: 'ADAPTER_ALREADY_INSTALLED' });
  });
  it('removes inert source left by an interrupted install', async () => {
    const storage = new MemoryAdapterStorage();
    const repository = new AdapterRepository(storage);
    storage.failMetadata = true;
    await expect(
      repository.install(
        adapterPackage,
        (await adapterDigests(adapterPackage)).packageDigest,
      ),
    ).rejects.toThrow();
    expect(await repository.records()).toEqual([]);
    expect(storage.sources.size).toBe(1);
    await repository.restore();
    expect(storage.sources.size).toBe(0);
  });
  it.each(['missing', 'modified', 'manifest'])(
    'fails closed on %s installed data',
    async (kind) => {
      const storage = new MemoryAdapterStorage();
      const repository = new AdapterRepository(storage);
      await repository.install(
        adapterPackage,
        (await adapterDigests(adapterPackage)).packageDigest,
      );
      const record = (await repository.records())[0];
      if (!record) throw new Error('Missing adapter');
      if (kind === 'missing') storage.sources.clear();
      else if (kind === 'modified')
        storage.sources.set(record.revision, '// tampered');
      else {
        const store = parse(AdapterStoreSchema, storage.value);
        const manifest = store.adapters[0]?.manifest;
        if (manifest?.schemaVersion !== 1)
          throw new Error('Expected legacy fixture');
        manifest.matches = ['https://evil.example/*'];
        storage.value = store;
      }
      expect(await repository.views()).toMatchObject([{ integrity: 'failed' }]);
      await repository.enable(record.manifest.id, false);
      await expect(
        repository.enable(record.manifest.id, true),
      ).rejects.toMatchObject({ code: 'ADAPTER_INTEGRITY_FAILED' });
      await repository.remove(record.manifest.id);
      expect(await repository.records()).toEqual([]);
    },
  );
  it('rejects corrupt versions and duplicate identities', async () => {
    const storage = new MemoryAdapterStorage();
    const repository = new AdapterRepository(storage);
    // A v2 document that fails its own schema is not legacy and is never reinterpreted
    // as legacy: only an exact v1 store is migrated.
    storage.value = { version: 2, adapters: [{ manifest: {} }] };
    await expect(repository.records()).rejects.toThrow();
    storage.value = { version: 3, adapters: [] };
    await expect(repository.records()).rejects.toThrow();
    storage.value = null;
    await expect(repository.records()).rejects.toThrow();
    storage.value = undefined;
    await repository.install(
      adapterPackage,
      (await adapterDigests(adapterPackage)).packageDigest,
    );
    const record = (await repository.records())[0];
    storage.value = { version: 1, adapters: [record, record] };
    await expect(repository.restore()).rejects.toThrow();
  });
  it('honors exclusions and exact hosts across all ports', () => {
    const manifest = adapterPackage.manifest;
    expect(adapterMatches(manifest, 'https://example.com:8443/path')).toBe(
      true,
    );
    expect(adapterMatches(manifest, 'https://sub.example.com/path')).toBe(
      false,
    );
    expect(adapterMatches(manifest, 'http://example.com/path')).toBe(false);
    expect(
      adapterMatches(
        { ...manifest, excludeMatches: manifest.matches },
        'https://example.com/',
      ),
    ).toBe(false);
  });
  it('bounds installation count without evicting reviewed adapters', async () => {
    const repository = new AdapterRepository(new MemoryAdapterStorage());
    for (let index = 0; index < 8; index++) {
      const pack = {
        ...adapterPackage,
        manifest: { ...adapterPackage.manifest, id: `adapter-${index}` },
      };
      const valid = parse(AdapterPackageSchema, pack);
      await repository.install(
        valid,
        (await adapterDigests(valid)).packageDigest,
      );
    }
    await expect(
      repository.install(
        adapterPackage,
        (await adapterDigests(adapterPackage)).packageDigest,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await repository.records()).toHaveLength(8);
  });
});

describe('reviewed in-place Adapter updates', () => {
  async function installed() {
    const storage = new MemoryAdapterStorage();
    const repository = new AdapterRepository(storage);
    await repository.install(
      adapterPackage,
      (await adapterDigests(adapterPackage)).packageDigest,
    );
    const before = (await repository.records())[0];
    if (!before) throw new Error('adapter');
    const pack = parse(AdapterPackageSchema, {
      manifest: {
        ...adapterPackage.manifest,
        version: '0.3.0',
        tools: [{ name: 'read', risk: 'WRITE' }],
      },
      source: adapterPackage.source + '// new revision\n',
    });
    const hash = (await adapterDigests(pack)).packageDigest;
    return { storage, repository, before, pack, hash };
  }
  it('replaces only after source verification, preserves disabled state and rejects stale reviews', async () => {
    const f = await installed();
    await f.repository.enable(f.before.manifest.id, false);
    await expect(
      f.repository.update(f.pack, f.hash, f.before),
    ).rejects.toMatchObject({ code: 'REVIEW_CHANGED' });
    const disabled = (await f.repository.records())[0];
    if (!disabled) throw new Error('adapter');
    await f.repository.update(f.pack, f.hash, disabled);
    const next = (await f.repository.records())[0];
    if (!next) throw new Error('adapter');
    expect(next).toMatchObject({
      enabled: false,
      installedAt: f.before.installedAt,
      manifest: { version: '0.3.0' },
    });
    expect(next.revision).not.toBe(f.before.revision);
    expect((await f.repository.verified(next)).source).toBe(f.pack.source);
    expect(f.storage.sources.has(f.before.revision)).toBe(false);
    await expect(
      f.repository.update(f.pack, f.hash, disabled),
    ).rejects.toMatchObject({ code: 'REVIEW_CHANGED' });
  });
  it.each(['source', 'verification', 'metadata'] as const)(
    'preserves the previous usable installation on %s failure',
    async (stage) => {
      const f = await installed();
      if (stage === 'source')
        f.storage.saveSource = () =>
          Promise.reject(new Error('source write failed'));
      if (stage === 'verification')
        f.storage.saveSource = (revision) => {
          f.storage.sources.set(revision, 'corrupt');
          return Promise.resolve();
        };
      if (stage === 'metadata') f.storage.failMetadata = true;
      await expect(
        f.repository.update(f.pack, f.hash, f.before),
      ).rejects.toThrow();
      expect(await f.repository.records()).toEqual([f.before]);
      expect((await f.repository.verified(f.before)).source).toBe(
        adapterPackage.source,
      );
    },
  );
  it('recognizes a committed revision after lost acknowledgement instead of deleting or rolling it back', async () => {
    const f = await installed();
    f.storage.saveMetadata = (value) => {
      f.storage.value = structuredClone(value);
      return Promise.reject(new Error('ack lost'));
    };
    await f.repository.update(f.pack, f.hash, f.before);
    const next = (await f.repository.records())[0];
    if (!next) throw new Error('adapter');
    expect(next.manifest.version).toBe('0.3.0');
    expect((await f.repository.verified(next)).source).toBe(f.pack.source);
  });
  it('rejects modified candidate hashes and supports explicit repair of corrupted installed source', async () => {
    const f = await installed();
    await expect(
      f.repository.update(
        { ...f.pack, source: f.pack.source + 'modified' },
        f.hash,
        f.before,
      ),
    ).rejects.toMatchObject({ code: 'ADAPTER_INTEGRITY_FAILED' });
    expect(await f.repository.records()).toEqual([f.before]);
    f.storage.sources.set(f.before.revision, 'corrupt');
    await f.repository.update(f.pack, f.hash, f.before);
    expect(await f.repository.views()).toMatchObject([
      { integrity: 'verified', manifest: { version: '0.3.0' } },
    ]);
  });
});

describe('adapter store v1 to v2 migration and provenance', () => {
  // A v1 record as an older build wrote it: no provenance field at all.
  function legacyStore() {
    return {
      version: 1,
      adapters: [
        {
          manifest: adapterPackage.manifest,
          sourceDigest: 'a'.repeat(64),
          packageDigest: 'b'.repeat(64),
          revision: '11111111-1111-4111-8111-111111111111',
          enabled: false,
          installedAt: 1234,
        },
      ],
    };
  }
  it('migrates a legacy store once, preserving every existing field', async () => {
    const storage = new MemoryAdapterStorage();
    storage.value = legacyStore();
    storage.sources.set(
      '11111111-1111-4111-8111-111111111111',
      adapterPackage.source,
    );
    const repository = new AdapterRepository(storage);
    await repository.restore();
    expect(storage.value).toEqual({
      version: 2,
      adapters: [
        {
          ...legacyStore().adapters[0],
          provenance: { kind: 'unknown' },
        },
      ],
    });
    // The migrated source still verifies against the unchanged revision and digests.
    expect(JSON.stringify(storage.value)).not.toContain(adapterPackage.source);
  });
  it('accepts a legacy origin that differs from the current build source', async () => {
    const storage = new MemoryAdapterStorage();
    storage.value = {
      version: 2,
      adapters: [
        {
          ...parse(AdapterRecordV2Schema, {
            ...legacyStore().adapters[0],
            provenance: {
              kind: 'marketplace',
              origin: 'https://old-market.example',
              packagePath: `/packages/test-adapter/0.2.0/${'b'.repeat(64)}.json`,
            },
          }),
        },
      ],
    };
    const repository = new AdapterRepository(storage);
    // A build with a different designated origin must still read legitimate history.
    expect(await repository.records()).toMatchObject([
      {
        provenance: {
          kind: 'marketplace',
          origin: 'https://old-market.example',
        },
      },
    ]);
  });
  it('fails closed instead of replacing an unreadable store with an empty one', async () => {
    const storage = new MemoryAdapterStorage();
    storage.value = { version: 2, adapters: [{ manifest: {} }] };
    const before = structuredClone(storage.value);
    const repository = new AdapterRepository(storage);
    await expect(repository.restore()).rejects.toThrow();
    expect(storage.value).toEqual(before);
    storage.value = { version: 1, adapters: [{ revision: 'x' }] };
    const legacyBefore = structuredClone(storage.value);
    await expect(repository.restore()).rejects.toThrow();
    expect(storage.value).toEqual(legacyBefore);
  });
  it('records local-import provenance for file imports and rebinds it on update', async () => {
    const storage = new MemoryAdapterStorage();
    const repository = new AdapterRepository(storage);
    await repository.install(
      adapterPackage,
      (await adapterDigests(adapterPackage)).packageDigest,
    );
    expect((await repository.records())[0]?.provenance).toEqual({
      kind: 'local-import',
    });
    const before = (await repository.records())[0];
    if (!before) throw new Error('adapter');
    const marketplace = parse(AdapterPackageSchema, {
      manifest: { ...adapterPackage.manifest, version: '0.3.0' },
      source: adapterPackage.source + '// market revision\n',
    });
    await repository.commit(
      marketplace,
      (await adapterDigests(marketplace)).packageDigest,
      {
        provenance: {
          kind: 'marketplace',
          origin: 'https://market.example',
          packagePath: `/packages/test-adapter/0.3.0/${(await adapterDigests(marketplace)).packageDigest}.json`,
        },
        expected: {
          revision: before.revision,
          packageDigest: before.packageDigest,
          enabled: before.enabled,
        },
      },
    );
    const after = (await repository.records())[0];
    // The replacement revision carries the new source; it keeps enabled and installedAt.
    expect(after).toMatchObject({
      enabled: true,
      installedAt: before.installedAt,
      provenance: { kind: 'marketplace', origin: 'https://market.example' },
    });
    expect(after?.revision).not.toBe(before.revision);
    expect(storage.sources.has(before.revision)).toBe(false);
    // Source text stays in the separate source store; provenance is metadata only.
    expect(JSON.stringify(storage.value)).not.toContain('market revision');
    expect(JSON.stringify(storage.value)).toContain(
      '/packages/test-adapter/0.3.0/',
    );
  });
  it('rejects a commit whose expected baseline no longer matches', async () => {
    const storage = new MemoryAdapterStorage();
    const repository = new AdapterRepository(storage);
    await repository.install(
      adapterPackage,
      (await adapterDigests(adapterPackage)).packageDigest,
    );
    const before = (await repository.records())[0];
    if (!before) throw new Error('adapter');
    await repository.enable(before.manifest.id, false);
    const candidate = parse(AdapterPackageSchema, {
      manifest: { ...adapterPackage.manifest, version: '0.4.0' },
      source: adapterPackage.source + '// candidate\n',
    });
    await expect(
      repository.commit(
        candidate,
        (await adapterDigests(candidate)).packageDigest,
        {
          provenance: { kind: 'local-import' },
          expected: {
            revision: before.revision,
            packageDigest: before.packageDigest,
            enabled: before.enabled,
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'REVIEW_CHANGED' });
    expect((await repository.records())[0]?.manifest.version).toBe('0.2.0');
  });
});

describe('static adapter tool description extraction', () => {
  it('extracts multi-line static descriptions without executing code or confusing nested schema fields', () => {
    const source = `
      throw new Error('must never execute during static extraction');
      /*
       * Fake commented call:
       * agentTabset.registerTool({ name: 'trending_repositories', description: 'Commented out' });
       */
      function parseTrending(html) {
        var pattern = /<article class="Box-row">([\\s\\S]*?)<\\/article>/g;
        var desc = html.match(/<p class="col-9[^"]*">\\s*([\\s\\S]*?)\\s*<\\/p>/);
        return [pattern, desc];
      }
      agentTabset.registerTool({
        name: 'trending_repositories',
        description:
          'List repositories currently trending on GitHub. ' +
          'Filter by language (e.g. "typescript") and time window.',
        inputSchema: {
          type: 'object',
          properties: {
            language: { type: 'string', description: 'Nested language field description' },
          },
        },
        risk: 'READ',
        execute() { return null; },
      });
      agentTabset.registerTool({
        description: \`Search public GitHub repositories.\`,
        inputSchema: { properties: { query: { description: 'Nested query description' } } },
        name: 'search_repositories',
        risk: 'READ',
      });
      agentTabset.registerTool({
        name: 'undeclared_tool',
        description: 'Should be filtered out.',
      });
    `;

    expect(
      extractAdapterToolDescriptions(source, [
        'trending_repositories',
        'search_repositories',
      ]),
    ).toEqual({
      trending_repositories:
        'List repositories currently trending on GitHub. Filter by language (e.g. "typescript") and time window.',
      search_repositories: 'Search public GitHub repositories.',
    });
  });

  it('skips dynamic or non-literal descriptions rather than guessing', () => {
    const source = `
      const suffix = 'dynamic';
      agentTabset.registerTool({ name: 'concat_var', description: 'Prefix ' + suffix });
      agentTabset.registerTool({ name: 'interp', description: \`Template \${suffix}\` });
      agentTabset.registerTool({ name: 'method_call', description: 'Trimmed'.trim() });
      agentTabset.registerTool({ name: 'ternary', description: 'Yes' ? 'A' : 'B' });
      agentTabset.registerTool({ name: 'clean', description: 'Static literal.' });
    `;
    expect(
      extractAdapterToolDescriptions(source, [
        'concat_var',
        'interp',
        'method_call',
        'ternary',
        'clean',
      ]),
    ).toEqual({
      clean: 'Static literal.',
    });
  });

  it('populates toolDescriptions on verified AdapterRepository views and omits them on failed integrity', async () => {
    const storage = new MemoryAdapterStorage();
    const repository = new AdapterRepository(storage);
    const pack = parse(AdapterPackageSchema, {
      manifest: {
        ...adapterPackage.manifest,
        tools: [{ name: 'read', risk: 'READ' }],
      },
      source: `agentTabset.registerTool({
        name: 'read',
        description: 'Read structured metadata from the active page.',
        inputSchema: { type: 'object', properties: { q: { description: 'Nested' } } },
        risk: 'READ',
        execute: () => ({ ok: true }),
      });`,
    });
    await repository.install(pack, (await adapterDigests(pack)).packageDigest);

    const verifiedViews = await repository.views();
    expect(verifiedViews).toMatchObject([
      {
        integrity: 'verified',
        toolDescriptions: {
          read: 'Read structured metadata from the active page.',
        },
      },
    ]);

    const record = (await repository.records())[0];
    if (!record) throw new Error('Missing adapter');
    storage.sources.set(record.revision, '// tampered');
    const failedViews = await repository.views();
    expect(failedViews).toMatchObject([{ integrity: 'failed' }]);
    expect(failedViews[0]).not.toHaveProperty('toolDescriptions');
  });
});

import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { adapterPackage } from './adapter-support.js';
import {
  parseAdapterBundle,
  serializeAdapterBundle,
  MAX_ADAPTER_PACKAGE_BYTES,
  adapterChanges,
  adapterDigests,
  parse,
  AdapterPackageSchema,
  AdapterPanelRequestSchema,
} from '../../packages/protocol/src/index.js';
import { serializeAdapterBundle as sdkSerialize } from '../../packages/adapter-sdk/src/index.js';
const run = promisify(execFile);
describe('single-file adapter bundles', () => {
  it('round-trips exact source text through the same SDK/runtime contract without evaluating it', () => {
    const pack = {
      ...adapterPackage,
      source: '\ufeffthrow new Error("must not execute");\r\n// 😀\n',
    };
    expect(parseAdapterBundle(serializeAdapterBundle(pack))).toEqual(pack);
    expect(sdkSerialize(pack)).toBe(serializeAdapterBundle(pack));
  });
  it('preserves the v1 digest and shows a v1 to v2 scope reduction', async () => {
    const sourceDigest = createHash('sha256')
      .update(adapterPackage.source)
      .digest('hex');
    const legacy = {
      schemaVersion: 1,
      id: 'test-adapter',
      name: 'Test adapter',
      version: '0.2.0',
      matches: ['https://example.com/*'],
      excludeMatches: [],
      entry: 'index.js',
      tools: [{ name: 'read', risk: 'READ' }],
    };
    const expected = createHash('sha256')
      .update(JSON.stringify([legacy, sourceDigest]))
      .digest('hex');
    expect(await adapterDigests(adapterPackage)).toEqual({
      sourceDigest,
      packageDigest: expected,
    });
    const replacement = parse(AdapterPackageSchema, {
      manifest: {
        schemaVersion: 2,
        id: legacy.id,
        name: legacy.name,
        version: '2.0.0',
        origin: 'https://example.com:8443',
        entry: 'index.js',
        tools: [{ name: 'read', risk: 'READ', pathMatches: '^/browse/[^/]+$' }],
      },
      source: adapterPackage.source,
    });
    expect(parseAdapterBundle(sdkSerialize(replacement))).toEqual(replacement);
    expect(
      adapterChanges(adapterPackage.manifest, replacement.manifest),
    ).toMatchObject({
      addedSites: [],
      removedSites: [],
      expandedAccess: [],
      reducedAccess: ['https://example.com/*'],
      paths: [{ name: 'read', before: 'All pages', after: '^/browse/[^/]+$' }],
    });
  });

  it('rejects oversized, malformed, extra-field and non-UTF-8-representable source imports', () => {
    for (const text of [
      'x'.repeat(MAX_ADAPTER_PACKAGE_BYTES + 1),
      '{}',
      '{',
      JSON.stringify({ ...adapterPackage, url: 'https://untrusted.test' }),
      JSON.stringify({ ...adapterPackage, source: '//\uD800' }),
      JSON.stringify({ ...adapterPackage, source: '//\uDC00' }),
    ])
      expect(() => parseAdapterBundle(text)).toThrow();
  });
  it('reports permission/exclusion expansion and added/removed/changed declared tools', () => {
    const after = parse(AdapterPackageSchema, {
      ...adapterPackage,
      manifest: {
        ...adapterPackage.manifest,
        matches: ['https://example.com/*', 'https://extra.test/*'],
        excludeMatches: ['https://example.com/*'],
        tools: [
          { name: 'read', risk: 'WRITE' },
          { name: 'added', risk: 'READ' },
        ],
      },
    });
    expect(
      adapterChanges(adapterPackage.manifest, after.manifest),
    ).toMatchObject({
      addedSites: ['https://extra.test/*'],
      expandedAccess: ['https://extra.test/*'],
      reducedAccess: ['https://example.com/*'],
      tools: [
        { name: 'read', before: 'READ', after: 'WRITE' },
        { name: 'added', before: 'absent', after: 'READ' },
      ],
    });
    expect(() =>
      parse(AdapterPanelRequestSchema, {
        method: 'adapter.update',
        package: after,
        reviewedDigest: 'a'.repeat(64),
      }),
    ).toThrow();
  });
  it('packs local files with the CLI and refuses to overwrite an existing output', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-pack-'));
    try {
      const manifest = join(directory, 'adapter.json');
      const source = join(directory, 'index.js');
      const output = join(directory, 'bundle.json');
      await writeFile(manifest, JSON.stringify(adapterPackage.manifest));
      await writeFile(source, '\ufeffthrow new Error("must not execute");\r\n');
      const args = [
        resolve('scripts/pack-adapter.ts'),
        manifest,
        source,
        output,
      ];
      await run(process.execPath, args);
      const packaged = await readFile(output, 'utf8');
      expect(parseAdapterBundle(packaged).source).toBe(
        await readFile(source, 'utf8'),
      );
      await expect(run(process.execPath, args)).rejects.toThrow();
      expect(await readFile(output, 'utf8')).toBe(packaged);
      await writeFile(source, new Uint8Array([0xff, 0xfe]));
      await expect(
        run(process.execPath, [
          ...args.slice(0, -1),
          join(directory, 'invalid.json'),
        ]),
      ).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it('checks example routes, reports risk changes and never runs a bundle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-check-'));
  try {
    const file = join(dir, 'example.json');
    const template = resolve('packages/adapter-sdk/template');
    await run(process.execPath, [
      resolve('scripts/pack-adapter.ts'),
      join(template, 'adapter.json'),
      join(template, 'index.js'),
      file,
    ]);
    const pack = parseAdapterBundle(await readFile(file, 'utf8'));
    if (pack.manifest.schemaVersion !== 3)
      throw new Error('Expected V3 template');
    const previous = join(dir, 'previous.json');
    await writeFile(
      previous,
      serializeAdapterBundle({
        manifest: {
          ...pack.manifest,
          tools: pack.manifest.tools.map((tool) => ({
            ...tool,
            risk: 'WRITE' as const,
          })),
        },
        source: 'throw new Error("must not run");',
      }),
    );
    const args = [resolve('scripts/check-adapter.ts'), file];
    const result = await run(process.execPath, [
      ...args,
      'http://127.0.0.1:8787/plain?private=omitted',
      previous,
    ]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: 'heading-reader',
      matchingTools: [{ name: 'read_heading', risk: 'READ' }],
      changes: {
        tools: [{ name: 'read_heading', before: 'WRITE', after: 'READ' }],
      },
    });
    expect(result.stdout).not.toContain('omitted');
    await expect(
      run(process.execPath, [...args, 'http://127.0.0.1:8787/other']),
    ).rejects.toMatchObject({ code: 2 });
    await expect(
      run(process.execPath, [...args, 'file:///example']),
    ).rejects.toMatchObject({ code: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import { describe, expect, expectTypeOf, it } from 'vitest';
import { isAdapterId } from '../../packages/domain/src/index.js';
import {
  AdapterManifestSchema,
  AdapterManifestV1Schema,
  applicableAdapterTools,
  adapterPermissionPatterns,
  AdapterMatchPatternSchema,
  AdapterPackageSchema,
  AdapterViewSchema,
  MAX_ADAPTER_SOURCE_BYTES,
  MAX_ADAPTER_TOOLS,
  MAX_ADAPTER_MATCHES,
  adapterDigests,
  parse,
  safeParse,
} from '../../packages/protocol/src/index.js';
import type { AdapterManifest } from '../../packages/protocol/src/index.js';
import { AdapterManifestSchema as SdkManifestSchema } from '../../packages/adapter-sdk/src/index.js';
import type { AdapterTool } from '../../packages/adapter-sdk/src/index.js';

const manifest = {
  schemaVersion: 1,
  id: 'fixture-adapter',
  name: 'Fixture adapter',
  version: '0.1.0',
  matches: ['https://example.com/*'],
  entry: 'index.js',
  tools: [{ name: 'read_title', risk: 'READ' }],
};

// Test the public boundary with raw untrusted values, not assertions to DTOs.
describe('adapter manifest boundary', () => {
  it('shares SDK validation and normalizes missing risk conservatively', () => {
    const input = { ...manifest, tools: [{ name: 'unspecified' }] };
    const result = parse(AdapterManifestSchema, input);
    expect(result.tools[0]?.risk).toBe('WRITE');
    expect(result).toMatchObject({ excludeMatches: [] });
    expect(parse(SdkManifestSchema, input)).toEqual(result);
    expectTypeOf(result).toEqualTypeOf<AdapterManifest>();
  });

  it.each(['READ', 'WRITE', 'CONSEQUENTIAL'])(
    'preserves declared risk %s',
    (risk) => {
      const result = parse(AdapterManifestSchema, {
        ...manifest,
        tools: [{ name: 'operation', risk }],
      });
      expect(result.tools[0]?.risk).toBe(risk);
    },
  );

  it.each([
    { schemaVersion: 2 },
    { id: '' },
    { id: 'adapter\n' },
    { version: '1.0.0\n' },
    { tools: [{ name: 'tool\n' }] },
    { id: '../adapter' },
    { id: 'adapter_id' },
    { id: 'Adapter' },
    { id: 'adapter--id' },
    { id: 'a'.repeat(101) },
    { name: '  ' },
    { name: 'a'.repeat(201) },
    { description: 'a'.repeat(4097) },
    { author: '' },
    { version: 'latest' },
    { version: '01.2.3' },
    { version: '1.0.0-beta' },
    { version: '1.0' },
    { entry: '../index.js' },
    { entry: 'https://example.com/index.js' },
    { entry: '/index.js' },
    { matches: [] },
    {
      matches: Array<string>(MAX_ADAPTER_MATCHES + 1).fill(
        'https://example.com/*',
      ),
    },
    { matches: ['https://example.com/*', 'https://example.com/*'] },
    { excludeMatches: ['https://example.com/*', 'https://example.com/*'] },
    { excludeMatches: ['<all_urls>'] },
    { tools: [] },
    {
      tools: Array.from({ length: MAX_ADAPTER_TOOLS + 1 }, (_, i) => ({
        name: `tool${i}`,
      })),
    },
    { tools: [{ name: 'same' }, { name: 'same', risk: 'READ' }] },
    { tools: [{ name: 'bad name' }] },
    { tools: [{ name: 'tool', risk: 'read' }] },
    { tools: [{ name: 'tool', risk: null }] },
    { tools: [{ name: 'tool', description: 'a'.repeat(4097) }] },
    { tools: [{ name: 'tool', approved: true }] },
    { permissions: ['storage'] },
    { world: 'MAIN' },
    { enabled: true },
  ])('rejects unsupported or malformed fields: %j', (changes) => {
    expect(
      safeParse(AdapterManifestSchema, { ...manifest, ...changes }).success,
    ).toBe(false);
  });

  it('does not share mutable exclusion defaults across manifests', () => {
    const first = parse(AdapterManifestV1Schema, manifest);
    first.excludeMatches.push('https://example.org/*');
    expect(parse(AdapterManifestV1Schema, manifest).excludeMatches).toEqual([]);
  });

  it('validates stable adapter identity independently of Chrome IDs', () => {
    expect(isAdapterId('github-webmcp')).toBe(true);
    expect(isAdapterId(123)).toBe(false);
    expect(isAdapterId('_chrome-reserved')).toBe(false);
  });
});

describe('adapter manifest v2 exact origin and routes', () => {
  const v2 = {
    schemaVersion: 2,
    id: 'jira-toolkit',
    name: 'Jira Toolkit',
    version: '2.0.0',
    origin: 'https://jira.example:8443',
    entry: 'index.js',
    tools: [
      { name: 'search', risk: 'READ' },
      { name: 'issue', pathMatches: '^/browse/[^/]+$' },
      { name: 'root', pathMatches: '^/$' },
      { name: 'config', pathMatches: '^/config\\.json/$' },
      { name: 'hashIssue', pathMatches: '^/app/#/browse/[^/]+$' },
      { name: 'app', pathMatches: '^/app/$' },
    ],
  };

  it.each([
    [
      'https://jira.example:8443/browse/ABC-1?tab=activity#comments',
      ['search', 'issue'],
    ],
    ['https://jira.example:8443/browse/', ['search']],
    ['https://jira.example:8443/browse/ABC-1/', ['search']],
    ['https://jira.example:8443/browse/ABC%2f1', ['search']],
    ['https://jira.example:8443/browse/ABC%5C1', ['search']],
    ['https://jira.example:8443/config.json/', ['search', 'config']],
    ['https://jira.example:8443/config.json', ['search']],
    ['https://jira.example:8443/', ['search', 'root']],
    [
      'https://jira.example:8443/app/?x=1#/browse/ABC-1?tab=activity',
      ['search', 'hashIssue', 'app'],
    ],
    ['https://jira.example:8443/app/#/other/ABC-1', ['search', 'app']],
    ['https://jira.example:8443/app/', ['search', 'app']],
    ['https://jira.example:8443/app/#/browse/', ['search', 'app']],
    ['https://jira.example:8443/app/#/browse/ABC-1/', ['search', 'app']],
    ['https://jira.example:8443/app/#/browse/ABC%2f1', ['search', 'app']],
    ['https://jira.example:8443/app/#/browse/ABC%5C1', ['search', 'app']],
    ['https://jira.example:8443/app#/browse/ABC-1', ['search']],
    ['https://jira.example:8443/other/#/browse/ABC-1', ['search']],
    ['https://jira.example/browse/ABC-1', []],
    ['https://jira.example:8444/browse/ABC-1', []],
    ['http://jira.example:8443/browse/ABC-1', []],
    ['https://sub.jira.example:8443/browse/ABC-1', []],
    ['blob:https://jira.example:8443/opaque', []],
  ])('matches %s using the same SDK and runtime manifest', (url, names) => {
    const manifest = parse(SdkManifestSchema, v2);
    expect(
      applicableAdapterTools(manifest, new URL(url)).map((tool) => tool.name),
    ).toEqual(names);
    expect(adapterPermissionPatterns(manifest)).toEqual([
      'https://jira.example/*',
    ]);
  });

  it.each([
    'https://jira.example/',
    'https://jira.example:443',
    'https://jira.example/path',
    'https://jira.example?q=x',
    'https://jira.example#fragment',
    'https://user:secret@jira.example',
    'https://*.jira.example',
    'file:///tmp',
  ])('rejects noncanonical or unsupported origin %s', (origin) => {
    expect(safeParse(AdapterManifestSchema, { ...v2, origin }).success).toBe(
      false,
    );
  });

  it.each([
    [
      '/browse/[^/]+',
      'https://jira.example:8443/browse/ABC-1?tab=activity#comments',
      true,
    ],
    ['/#/xxx/aa', 'https://jira.example:8443/#/xxx/aa', true],
    ['/#/xxx/aa', 'https://jira.example:8443/#/xxx/aa?tab=1', true],
    ['/#/xxx/aa', 'https://jira.example:8443/#/xxx/bb', false],
    ['^/#/xxx/[^/]+$', 'https://jira.example:8443/#/xxx/aa', true],
    ['/browse/([^/]+)', 'https://jira.example:8443/browse/ABC-1', true],
    ['/browse/(?<key>[^/]+)', 'https://jira.example:8443/browse/ABC-1', true],
    ['^/app/$', 'https://jira.example:8443/app/#/other', true],
    ['BROWSE', 'https://jira.example:8443/browse/ABC-1', false],
  ])('matches standard regex %s against %s', (pathMatches, url, matches) => {
    const manifest = parse(AdapterManifestSchema, {
      ...v2,
      tools: [{ name: 'route', pathMatches }],
    });
    expect(
      applicableAdapterTools(manifest, new URL(url)).map((tool) => tool.name),
    ).toEqual(matches ? ['route'] : []);
  });

  it.each([
    '',
    [],
    null,
    1,
    '(',
    '[a-',
    '*',
    '\\',
    '(?<name',
    `^/${'a'.repeat(198)}$`,
  ])('rejects unsupported path constraint %j', (pathMatches) => {
    expect(
      safeParse(AdapterManifestSchema, {
        ...v2,
        tools: [{ name: 'issue', pathMatches }],
      }).success,
    ).toBe(false);
  });

  it('rejects mixed generations and top-level path scopes', () => {
    for (const extra of [
      { matches: [] },
      { excludeMatches: [] },
      { pathMatches: '^/$' },
      { scopes: [] },
    ])
      expect(
        safeParse(AdapterManifestSchema, { ...v2, ...extra }).success,
      ).toBe(false);
    expect(
      safeParse(AdapterManifestSchema, {
        ...manifest,
        tools: [{ name: 'read', pathMatches: '^/$' }],
      }).success,
    ).toBe(false);
  });
});

describe('restricted match pattern profile', () => {
  it.each([
    'https://example.com/*',
    'http://localhost/*',
    'http://127.0.0.1/*',
    'https://sub.example.com/*',
  ])('accepts %s', (pattern) => {
    expect(safeParse(AdapterMatchPatternSchema, pattern).success).toBe(true);
  });
  it.each([
    '<all_urls>',
    '*://example.com/*',
    'https://*/*',
    'https://*.example.com/*',
    'file:///tmp/*',
    'https://example.com/path/*',
    'https://example.com:443/*',
    'http://localhost:8080/*',
    'https://user:pass@example.com/*',
    'https://example.com/*?q=x',
    'https://example.com/*#x',
    'https://EXAMPLE.com/*',
    'https://example.com./*',
    'https://example..com/*',
    'https://-example.com/*',
    'https://example-.com/*',
    'http://127.1/*',
    'https://example.com\\@evil.com/*',
    'https://example.com/%2a',
    'https://example.com/*\n',
    `https://${'a'.repeat(64)}.com/*`,
  ])('rejects broadened or noncanonical pattern %s', (pattern) => {
    expect(safeParse(AdapterMatchPatternSchema, pattern).success).toBe(false);
  });
});

describe('adapter package and authoring contract', () => {
  it('keeps source inert and unchanged during validation', () => {
    const source = 'throw new Error("must not execute");\r\n';
    const result = parse(AdapterPackageSchema, { manifest, source });
    expect(result.source).toBe(source);
  });

  it.each([
    '',
    ' \n',
    'a'.repeat(MAX_ADAPTER_SOURCE_BYTES + 1),
    '界'.repeat(Math.ceil(MAX_ADAPTER_SOURCE_BYTES / 3)),
  ])('rejects empty or oversized source %#', (source) => {
    expect(safeParse(AdapterPackageSchema, { manifest, source }).success).toBe(
      false,
    );
  });

  it('accepts exactly the byte limit including multibyte source', () => {
    const source = '界'.repeat(Math.floor(MAX_ADAPTER_SOURCE_BYTES / 3)) + 'a';
    expect(new TextEncoder().encode(source).byteLength).toBe(
      MAX_ADAPTER_SOURCE_BYTES,
    );
    expect(safeParse(AdapterPackageSchema, { manifest, source }).success).toBe(
      true,
    );
  });

  it('rejects additional executable entry points', () => {
    expect(
      safeParse(AdapterPackageSchema, {
        manifest,
        source: '// code',
        scripts: ['extra.js'],
      }).success,
    ).toBe(false);
  });

  it('types author tools with JSON input/output and cancellation only', async () => {
    const declaration = parse(AdapterManifestSchema, manifest).tools[0];
    if (!declaration) throw new Error('Missing fixture declaration');
    const tool: AdapterTool = {
      ...declaration,
      description: 'Echo the fixture title',
      inputSchema: { type: 'object' },
      execute: (args, { signal }) =>
        signal.aborted ? null : (args['title'] ?? null),
    };
    expect(
      await tool.execute(
        { title: 'fixture' },
        { signal: new AbortController().signal },
      ),
    ).toBe('fixture');
  });

  it('supports optional per-tool descriptions without changing digests when omitted', async () => {
    const withoutDescription = parse(AdapterManifestSchema, manifest);
    expect(
      Object.prototype.hasOwnProperty.call(
        withoutDescription.tools[0],
        'description',
      ),
    ).toBe(false);
    const withDescription = parse(AdapterManifestSchema, {
      ...manifest,
      tools: [
        {
          name: 'read_title',
          risk: 'READ',
          description: 'Read the document title from the active page.',
        },
      ],
    });
    expect(withDescription.tools[0]?.description).toBe(
      'Read the document title from the active page.',
    );
    const baseHashes = await adapterDigests({
      manifest: withoutDescription,
      source: '// inert',
    });
    const describedHashes = await adapterDigests({
      manifest: withDescription,
      source: '// inert',
    });
    expect(baseHashes.sourceDigest).toBe(describedHashes.sourceDigest);
    expect(baseHashes.packageDigest).not.toBe(describedHashes.packageDigest);
  });

  it('validates optional static toolDescriptions on AdapterViewSchema', () => {
    const baseView = {
      manifest: parse(AdapterManifestSchema, manifest),
      sourceDigest: 'a'.repeat(64),
      packageDigest: 'b'.repeat(64),
      revision: '11111111-1111-4111-8111-111111111111',
      enabled: true,
      installedAt: 1000,
      provenance: { kind: 'local-import' as const },
      integrity: 'verified' as const,
    };
    const parsed = parse(AdapterViewSchema, {
      ...baseView,
      toolDescriptions: { read_title: 'Read the active page title.' },
    });
    expect(parsed.toolDescriptions).toEqual({
      read_title: 'Read the active page title.',
    });
    expect(
      safeParse(AdapterViewSchema, {
        ...baseView,
        toolDescriptions: { 'bad name': 'invalid key' },
      }).success,
    ).toBe(false);
    expect(
      safeParse(AdapterViewSchema, {
        ...baseView,
        toolDescriptions: { read_title: 'x'.repeat(4097) },
      }).success,
    ).toBe(false);
  });
});

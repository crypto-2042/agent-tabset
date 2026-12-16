import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateKeyPairSync, sign } from 'node:crypto';
import { it, expect } from 'vitest';
import {
  parse,
  AdapterPackageSchema,
  adapterDigests,
  adapterSigningPayload,
  adapterUpdateBlock,
  applicableAdapterTools,
  matchAdapterRoute,
} from '../../packages/protocol/src/index.js';
import { AdapterRepository } from '../../apps/extension/runtime/adapters.js';
import { MemoryAdapterStorage } from './adapter-support.js';
import { definitions } from '../../scripts/adapter-definitions.js';
import { matchesShape } from '../../apps/extension/runtime/tool-shape.js';

const source = `throw new Error('must not execute when packaging');
defineTool({
 name:'read',title:'Read',description:'A reviewed tool',pathMatches:'/:owner/:repo',
 inputSchema:{type:'object',properties:{x:{type:'integer'}},required:['x'],additionalProperties:false},
 outputSchema:{type:'object'}, annotations:{readOnlyHint:true}, execute(args){return args;}
});`;
function pack() {
  return parse(AdapterPackageSchema, {
    source,
    manifest: {
      schemaVersion: 3,
      id: 'public-repo',
      origin: 'https://github.com',
      version: '1.0.0',
      name: 'Repository',
      entry: 'index.js',
      capabilities: {
        domRead: true,
        domWrite: false,
        network: [],
        openTabs: false,
        storage: false,
      },
      tools: definitions(source),
    },
  });
}
function signed() {
  const unsigned = pack();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publisher = {
    publicKey: publicKey
      .export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('hex'),
    signature: sign(null, adapterSigningPayload(unsigned), privateKey).toString(
      'hex',
    ),
  };
  return parse(AdapterPackageSchema, {
    manifest: { ...unsigned.manifest, publisher },
    source,
  });
}
it('extracts literal tools without evaluating the adapter and enforces exact routes', () => {
  const { manifest } = pack();
  expect(
    applicableAdapterTools(manifest, new URL('https://github.com/a/b?q=1')),
  ).toMatchObject([{ name: 'read', risk: 'READ' }]);
  expect(
    applicableAdapterTools(manifest, new URL('https://github.com/a/b/c')),
  ).toEqual([]);
  expect(matchAdapterRoute('/:owner/:repo', '/one/two%2Fthree')).toBe(false);
  expect(
    matchAdapterRoute('/app/#/issues/:id', '/app/', '#/issues/42?tab=1'),
  ).toBe(true);
  expect(() =>
    definitions(source.replace("name:'read'", 'name:computeName()')),
  ).toThrow();
  expect(() =>
    parse(AdapterPackageSchema, {
      ...pack(),
      manifest: {
        ...manifest,
        tools: definitions(source.replace('/:owner/:repo', '^/.*$')),
      },
    }),
  ).toThrow();
});
it('checks input fields before invoking a callback', () => {
  const schema = definitions(source)[0]!.inputSchema;
  expect(matchesShape(schema, { x: 3 })).toBe(true);
  for (const value of [{}, { x: '3' }, { x: 3, y: 0 }])
    expect(matchesShape(schema, value)).toBe(false);
});
it('keeps V3 signatures and digests across storage key ordering and rejects modified content', async () => {
  const bundle = signed();
  const original = await adapterDigests(bundle);
  const sorted: unknown = JSON.parse(
    JSON.stringify(bundle, (_key, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
          )
        : value,
    ),
  );
  expect(await adapterDigests(parse(AdapterPackageSchema, sorted))).toEqual(
    original,
  );
  await expect(
    adapterDigests({ ...bundle, source: source + ' ' }),
  ).rejects.toThrow();
  await expect(
    adapterDigests({
      ...bundle,
      manifest: { ...bundle.manifest, name: 'Replacement' },
    }),
  ).rejects.toThrow();
});
it('pins the publisher key across updates, rejecting unsigned or different signers', async () => {
  const repo = new AdapterRepository(new MemoryAdapterStorage());
  const initial = signed();
  await repo.install(initial, (await adapterDigests(initial)).packageDigest);
  const before = (await repo.records())[0]!;
  for (const replacement of [signed(), pack()]) {
    await expect(
      repo.update(
        replacement,
        (await adapterDigests(replacement)).packageDigest,
        before,
      ),
    ).rejects.toMatchObject({ code: 'ADAPTER_INTEGRITY_FAILED' });
  }
  expect(await repo.records()).toEqual([before]);
});

it('builds a signed package without importing the input JS', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'signed-adapter-'));
  try {
    const key = join(dir, 'private.pem');
    const { privateKey } = generateKeyPairSync('ed25519');
    await writeFile(key, privateKey.export({ format: 'pem', type: 'pkcs8' }), {
      mode: 0o600,
    });
    const manifest = join(dir, 'adapter.json'),
      js = join(dir, 'index.js'),
      output = join(dir, 'package.json');
    await writeFile(
      manifest,
      JSON.stringify({ ...pack().manifest, tools: undefined }),
    );
    await writeFile(js, source);
    await promisify(execFile)(
      process.execPath,
      [resolve('scripts/pack-adapter.ts'), manifest, js, output],
      { env: { ...process.env, AGENT_TABSET_SIGNING_KEY: key } },
    );
    const parsed = parse(
      AdapterPackageSchema,
      JSON.parse(await readFile(output, 'utf8')),
    );
    expect(parsed.manifest).toHaveProperty('publisher.signature');
    await expect(adapterDigests(parsed)).resolves.toHaveProperty(
      'sourceDigest',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('rejects a version rollback and accepts a newer build from the installed signer', () => {
  const old = signed().manifest;
  if (old.schemaVersion !== 3) throw new Error('Expected V3');
  expect(adapterUpdateBlock(old, { ...old, version: '0.9.0' })).toBe('version');
  expect(adapterUpdateBlock(old, old)).toBe('version');
  expect(adapterUpdateBlock(old, { ...old, version: '1.0.1' })).toBeUndefined();
});

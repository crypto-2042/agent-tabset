import { readBounded } from './adapter-file.ts';
import {
  parseAdapterBundle,
  MAX_ADAPTER_PACKAGE_BYTES,
  applicableAdapterTools,
  adapterChanges,
  adapterDigests,
  adapterPermissionPatterns,
  parse,
  WebUrlSchema,
} from '../packages/adapter-sdk/dist/index.js';

async function bundle(path: string) {
  const bytes = await readBounded(path, MAX_ADAPTER_PACKAGE_BYTES);
  return parseAdapterBundle(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  );
}

const [file, page, previous, extra] = process.argv.slice(2);
if (!file || !page || extra !== undefined) {
  process.stderr.write(
    'Usage: pnpm adapter:check <package.json> <page-url> [previous-package.json]\n',
  );
  process.exitCode = 1;
} else {
  try {
    const pack = await bundle(file);
    const url = new URL(parse(WebUrlSchema, page));
    const { manifest } = pack;
    const before = previous ? (await bundle(previous)).manifest : undefined;
    if (before && before.id !== manifest.id)
      throw new Error('Different adapter IDs');
    const matches = applicableAdapterTools(manifest, url);
    process.stdout.write(
      JSON.stringify(
        {
          id: manifest.id,
          version: manifest.version,
          ...(await adapterDigests(pack)),
          permissions: adapterPermissionPatterns(manifest),
          matchingTools: matches.map(({ name, risk }) => ({ name, risk })),
          ...(before ? { changes: adapterChanges(before, manifest) } : {}),
        },
        null,
        2,
      ) + '\n',
    );
    if (!matches.length) {
      process.stderr.write(
        'No matching tools. Check origin, port, exclusions and route.\n',
      );
      process.exitCode = 2;
    }
  } catch {
    process.stderr.write(
      'Check package encoding, size, manifest, HTTP(S) page URL and matching adapter IDs.\n',
    );
    process.exitCode = 1;
  }
}

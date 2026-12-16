import { readBounded } from './adapter-file.ts';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import {
  AdapterPackageSchema,
  adapterDigests,
  JsonObjectSchema,
  parse,
  serializeAdapterBundle,
} from '../packages/adapter-sdk/dist/index.js';
import {
  MAX_ADAPTER_SOURCE_BYTES,
  adapterSigningPayload,
} from '../packages/protocol/dist/index.js';

const [manifestPath, sourcePath, outputPath, extra] = process.argv.slice(2);
if (!manifestPath || !sourcePath || !outputPath || extra) {
  process.stderr.write(
    'Usage: pnpm adapter:pack <adapter.json> <index.js> <output.json>\n',
  );
  process.exitCode = 1;
} else {
  try {
    const [manifestBytes, sourceBytes] = await Promise.all([
      readBounded(manifestPath, 128 * 1024),
      readBounded(sourcePath, MAX_ADAPTER_SOURCE_BYTES),
    ]);
    const raw: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes),
    );
    const source = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(sourceBytes);
    const manifest = parse(JsonObjectSchema, raw);
    if (manifest['schemaVersion'] === 3 && !Object.hasOwn(manifest, 'tools')) {
      const { definitions } = await import('./adapter-definitions.ts');
      manifest['tools'] = definitions(source);
    }
    let pack = parse(AdapterPackageSchema, { manifest, source });
    const pem = process.env['AGENT_TABSET_SIGNING_KEY'];
    if (pem) {
      if (pack.manifest.schemaVersion !== 3 || pack.manifest.publisher)
        throw new Error('Expected unsigned V3');
      const key = createPrivateKey(Buffer.from(await readBounded(pem, 16384)));
      if (key.asymmetricKeyType !== 'ed25519')
        throw new Error('Expected Ed25519');
      const publicKey = createPublicKey(key)
        .export({ type: 'spki', format: 'der' })
        .subarray(-32)
        .toString('hex');
      const signature = sign(null, adapterSigningPayload(pack), key).toString(
        'hex',
      );
      pack = parse(AdapterPackageSchema, {
        manifest: { ...pack.manifest, publisher: { publicKey, signature } },
        source,
      });
    }
    await adapterDigests(pack);
    await writeFile(outputPath, serializeAdapterBundle(pack), {
      flag: 'wx',
      mode: 0o600,
    });
    process.stdout.write(`Created adapter package: ${outputPath}\n`);
  } catch {
    process.stderr.write(
      'Adapter packaging failed. Check UTF-8 input, size limits, manifest validity and a new output path. No existing file was overwritten.\n',
    );
    process.exitCode = 1;
  }
}

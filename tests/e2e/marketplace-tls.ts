import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// A deterministic marketplace origin for tests. Real builds never use a `.test` host:
// the production configuration rejects reserved and single-label names, and this
// material only ever signs a loopback fixture.
export const MARKETPLACE_HOST = 'marketplace.test';

export interface MarketplaceCertificate {
  certificate: Buffer;
  key: Buffer;
  // Path of the PEM the browser is told to trust for this one origin.
  authorityPath: string;
}

// The extension requires the marketplace origin to be an exact canonical HTTPS origin,
// so the browser test cannot fall back to HTTP, a wildcard match or `--ignore-certificate-errors`.
// A self-signed certificate with explicit SANs is generated once per run and injected
// through Chrome's `--ignore-certificate-errors-spki-list`, which trusts exactly this
// certificate's SPKI rather than disabling verification globally.
export async function marketplaceCertificate(
  directory: string,
): Promise<MarketplaceCertificate> {
  await mkdir(directory, { recursive: true });
  const keyPath = join(directory, 'marketplace.key.pem');
  const certificatePath = join(directory, 'marketplace.cert.pem');
  const spkiPath = join(directory, 'marketplace.spki.txt');
  try {
    await access(spkiPath);
  } catch {
    const config = join(directory, 'marketplace.cnf');
    await writeFile(
      config,
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = v3_req',
        'prompt = no',
        '[dn]',
        `CN = ${MARKETPLACE_HOST}`,
        '[v3_req]',
        'subjectAltName = @alt',
        'basicConstraints = critical,CA:FALSE',
        'keyUsage = critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage = serverAuth',
        '[alt]',
        `DNS.1 = ${MARKETPLACE_HOST}`,
        'DNS.2 = localhost',
        'IP.1 = 127.0.0.1',
        '',
      ].join('\n'),
    );
    await run('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certificatePath,
      '-days',
      '2',
      '-config',
      config,
    ]);
    const { stdout } = await run('openssl', [
      'x509',
      '-in',
      certificatePath,
      '-pubkey',
      '-noout',
    ]);
    const publicKeyPath = join(directory, 'marketplace.pub.pem');
    await writeFile(publicKeyPath, stdout);
    const der = await run('openssl', [
      'pkey',
      '-pubin',
      '-in',
      publicKeyPath,
      '-outform',
      'DER',
    ]);
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new Uint8Array(der.stdout ? Buffer.from(der.stdout) : []),
    );
    // Chrome expects the base64 form of the certificate's public-key SHA-256.
    const spki = Buffer.from(digest).toString('base64');
    await writeFile(spkiPath, spki);
  }
  return {
    certificate: await readFile(certificatePath),
    key: await readFile(keyPath),
    authorityPath: certificatePath,
  };
}

export async function spkiArgument(directory: string): Promise<string> {
  const spki = (
    await readFile(join(directory, 'marketplace.spki.txt'), 'utf8')
  ).trim();
  return `--ignore-certificate-errors-spki-list=${spki}`;
}

import { createPublicKey } from 'node:crypto';

// Stable public RSA-2048 SPKI keys. The dev-market key pins the unpacked extension
// ID. The former default key is retained for isolated identity migration tests.
export const DEFAULT_MANIFEST_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyW1zJkvJrIZihKCxXNzcTxdBQsyC7VwIRylDXRbxhahWzWV+clt+IfOJMe2cq/0jUEadXxNdT1wSOb5loUj4PEoTpTPiXEEt92Qb2TiLkVkzAYAR/f1x7+geQtnnh7EhwqvGkUFXlt7Mp3tFrpjivxHg7rS3iSMloxlzfAZdtzlSEuptQyacDZ9rRRcp1e1I5Huk629yeqwVGSWVdKqrRx5S+EOX2uMARK5mmKKceWo8DddN1bD7ECEIdFL+K12qSVrpCY/TUnApyt+XqrXflPdw6URcTBKE1PArLGURv70Or88zS8RivFxe7jwYoGCzXJ+4MgqSAk/0lhzxsgQXOwIDAQAB';

export const DEV_MARKET_MANIFEST_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwZd5PdNCS/7hftYYCnGpxA58jOnmIqaQrL/xnvL304GH3qFOC56TR0NwAHzo2HYFHEQr2KoBTVaVOitT4v/JQxiX0foWQAtOI4xuMuxFaqOMVcbo9TD47IrlHhbt2SCnINSDUb6qtSl/4JDD6aGy6qkBYylRkp1xKWeyD8aUSqJ3n/o84ohhRK0oFSeNB/BMhTl4dWAmx4HTNVEulnUi6w4RKZBT8YLuT16OhMrX7hvqNV1C/IR2YY6ORD3Pg3IpUqobUYVwfiJ01XDKZFmS2oA+ORusE7aZIFoAQDqgImrK3j6dD/dudYV8fDPkJvq2CLgEV9fx1ipqq9nq9KCquwIDAQAB';

export const DEFAULT_EXTENSION_ID = 'cfaikkediplblhnfcnppkomphbjpclcb';
export const DEV_MARKET_EXTENSION_ID = 'fobfppgppokdaehjdpeflailooffemee';

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MIN_SPKI_BYTES = 128;
const MAX_SPKI_BYTES = 1024;

function decodeCanonicalBase64(value: string): Uint8Array | undefined {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !BASE64_PATTERN.test(value)
  )
    return undefined;
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return undefined;
  }
  if (binary.length < MIN_SPKI_BYTES || binary.length > MAX_SPKI_BYTES)
    return undefined;
  if (btoa(binary) !== value) return undefined;
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  try {
    const key = createPublicKey({
      key: Buffer.from(bytes),
      format: 'der',
      type: 'spki',
    });
    if (!key.export({ format: 'der', type: 'spki' }).equals(bytes))
      return undefined;
  } catch {
    return undefined;
  }
  return bytes;
}

export function parseManifestKey(
  raw: string | undefined,
  options: { devMarket?: boolean } = {},
): string | undefined {
  const value = raw?.trim() ?? '';
  if (value === '')
    return options.devMarket ? DEV_MARKET_MANIFEST_KEY : DEFAULT_MANIFEST_KEY;
  if (value === 'default') return DEFAULT_MANIFEST_KEY;
  if (value === 'dev-market') return DEV_MARKET_MANIFEST_KEY;
  if (value === 'none') return undefined;
  if (!decodeCanonicalBase64(value))
    throw new Error(
      'AGENT_TABSET_MANIFEST_KEY must be "default", "dev-market", "none", or a canonical Base64 DER SPKI public key.',
    );
  return value;
}

export async function extensionIdFromManifestKey(key: string): Promise<string> {
  const bytes = decodeCanonicalBase64(key);
  if (!bytes) throw new Error('Invalid manifest key.');
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let id = '';
  for (let index = 0; index < 16; index += 1) {
    const byte = digest[index] ?? 0;
    id += String.fromCharCode(97 + (byte >> 4));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

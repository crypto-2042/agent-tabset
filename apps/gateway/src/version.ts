import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

const FALLBACK_VERSION = '0.2.3';

function parseSemver(version: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return left === right ? 0 : left < right ? -1 : 1;
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function formatVersionMismatchNotice(
  extensionVersion: string,
  gatewayVersion: string,
): string | undefined {
  if (extensionVersion === gatewayVersion) return undefined;
  const order = compareVersions(extensionVersion, gatewayVersion);
  if (order < 0) {
    return `AgentTabset version mismatch: Chrome extension is v${extensionVersion}, Gateway is v${gatewayVersion}. Reload the updated extension in chrome://extensions.`;
  }
  if (order > 0) {
    return `AgentTabset version mismatch: Chrome extension is v${extensionVersion}, Gateway is v${gatewayVersion}. Rebuild or update the Gateway package.`;
  }
  return `AgentTabset version mismatch: Chrome extension is v${extensionVersion}, Gateway is v${gatewayVersion}.`;
}

export function readGatewayVersion(): string {
  try {
    const packageUrl = new URL('../package.json', import.meta.url);
    const raw: unknown = JSON.parse(readFileSync(packageUrl, 'utf8'));
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      const version: unknown = Reflect.get(raw, 'version');
      if (typeof version === 'string' && version.trim().length > 0) {
        return version.trim();
      }
    }
  } catch {
    // Fall back when bundled or run outside the package root.
  }
  return FALLBACK_VERSION;
}

export const GATEWAY_VERSION = readGatewayVersion();

async function collectFiles(
  current: string,
  match: (name: string) => boolean,
): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full, match)));
    } else if (entry.isFile() && match(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

// Computes a deterministic 64-char hex SHA-256 fingerprint of the compiled Gateway
// directory so a newly launched MCP client can detect when a running Hub was spawned
// from an older build and gracefully hot-upgrade it without restarting other clients.
export async function computeGatewayBuildId(cliPath: string): Promise<string> {
  const canonicalCli = resolve(cliPath);
  const root = dirname(canonicalCli);
  const hash = createHash('sha256');
  hash.update(`agent-tabset-gateway-build-v1:${GATEWAY_VERSION}\0`);
  let files = await collectFiles(root, (name) => name.endsWith('.js'));
  if (files.length === 0) {
    files = await collectFiles(
      root,
      (name) =>
        name.endsWith('.ts') &&
        !name.endsWith('.d.ts') &&
        !name.endsWith('.test.ts'),
    );
  }
  files.sort((a, b) => relative(root, a).localeCompare(relative(root, b)));
  if (files.length === 0) {
    hash.update(await readFile(canonicalCli));
  } else {
    for (const file of files) {
      hash.update(relative(root, file));
      hash.update('\0');
      hash.update(await readFile(file));
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

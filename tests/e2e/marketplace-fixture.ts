import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { Server } from 'node:https';
import {
  adapterDigests,
  parse,
  AdapterPackageSchema,
} from '../../packages/protocol/src/index.js';
import type { AdapterPackage } from '../../packages/protocol/src/index.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MARKETPLACE_HOST, marketplaceCertificate } from './marketplace-tls.js';

export interface MarketplaceRelease {
  pack: AdapterPackage;
  packageDigest: string;
  sourceDigest: string;
  packagePath: string;
}

export type MarketplaceMode =
  'serve' | 'redirect' | 'slow' | 'truncate' | 'bom';

export interface MarketplaceFixture {
  origin: string;
  available: boolean;
  port: number;
  releases: Map<string, MarketplaceRelease>;
  requests: { path: string; method: string }[];
  setMode(mode: MarketplaceMode): void;
  close(): Promise<void>;
}

async function buildReleases(
  revisions: readonly AdapterPackage[],
): Promise<Map<string, MarketplaceRelease>> {
  const releases = new Map<string, MarketplaceRelease>();
  for (const pack of revisions) {
    const parsed = parse(AdapterPackageSchema, pack);
    const hashes = await adapterDigests(parsed);
    const packagePath = `/packages/${parsed.manifest.id}/${parsed.manifest.version}/${hashes.packageDigest}.json`;
    releases.set(packagePath, {
      pack: parsed,
      ...hashes,
      packagePath,
    });
  }
  return releases;
}

function createMarketplaceHandler(
  releases: Map<string, MarketplaceRelease>,
  requests: { path: string; method: string }[],
  mode: { value: MarketplaceMode },
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    const path = request.url ?? '';
    if (path === '/favicon.ico') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (path === '/' || path.startsWith('/adapters/')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>Marketplace Fixture</title>');
      return;
    }
    requests.push({ path, method: request.method ?? '' });
    if (mode.value === 'redirect') {
      response.writeHead(302, { location: path });
      response.end();
      return;
    }
    const release = releases.get(path);
    if (!release) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
      return;
    }
    const body = JSON.stringify({
      manifest: release.pack.manifest,
      source: release.pack.source,
    });
    if (mode.value === 'slow') {
      // A stream that never finishes within the download budget.
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write(body.slice(0, 16));
      return;
    }
    if (mode.value === 'truncate') {
      // Content-Length promises more than the body delivers, and the bytes that do
      // arrive are not valid UTF-8.
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body) + 64),
      });
      response.end(Buffer.from([0x7b, 0x22, 0xff, 0xfe]));
      return;
    }
    if (mode.value === 'bom') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)]),
      );
      return;
    }
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(body);
  };
}

// The marketplace side of the handoff: an immutably addressed package served over
// HTTPS, exactly as the extension contract requires. Every behaviour the extension must
// refuse is served from here too, so the browser test exercises real TLS and real
// network conditions rather than a mocked fetch.
export async function startMarketplace(
  directory: string,
  revisions: readonly AdapterPackage[],
): Promise<MarketplaceFixture> {
  const tls = await marketplaceCertificate(directory);
  const releases = await buildReleases(revisions);
  const requests: { path: string; method: string }[] = [];
  // Fixed conditions the test switches on, so one fixture can serve the happy path and
  // the abuse cases the extension has to refuse.
  const mode: { value: MarketplaceMode } = { value: 'serve' };
  const server: Server = createServer(
    { cert: tls.certificate, key: tls.key },
    createMarketplaceHandler(releases, requests, mode),
  );
  const listening = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(443, '127.0.0.1', () => resolve(true));
  });
  if (!listening) {
    return {
      origin: `https://${MARKETPLACE_HOST}`,
      available: false,
      port: 443,
      releases,
      requests,
      setMode: (value: MarketplaceMode) => {
        mode.value = value;
      },
      close: async () => {},
    };
  }
  return {
    origin: `https://${MARKETPLACE_HOST}`,
    available: true,
    port: 443,
    releases,
    requests,
    setMode: (value: MarketplaceMode) => {
      mode.value = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

// Explicit loopback development fixture over HTTP (`http://127.0.0.1:<port>`). Exercises
// the full real-browser external messaging, status probe, download, SHA-256 verification
// and Settings review pipeline without requiring root privileges to bind port 443.
export async function startLoopbackMarketplace(
  revisions: readonly AdapterPackage[],
  port: number,
): Promise<MarketplaceFixture> {
  const releases = await buildReleases(revisions);
  const requests: { path: string; method: string }[] = [];
  const mode: { value: MarketplaceMode } = { value: 'serve' };
  const server = createHttpServer(
    createMarketplaceHandler(releases, requests, mode),
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    origin: `http://127.0.0.1:${port}`,
    available: true,
    port,
    releases,
    requests,
    setMode: (value: MarketplaceMode) => {
      mode.value = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

export async function marketplaceAdapter(
  name: string,
): Promise<AdapterPackage> {
  const manifest: unknown = JSON.parse(
    await readFile(join('fixtures', 'adapter', 'adapter.json'), 'utf8'),
  );
  return parse(AdapterPackageSchema, {
    manifest: { ...(manifest as object), name },
    source: await readFile(join('fixtures', 'adapter', 'index.js'), 'utf8'),
  });
}

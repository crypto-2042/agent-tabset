import type { AdapterId } from '@agent-tabset/domain';
import * as v from 'valibot';
import {
  AdapterIdSchema,
  AdapterVersionSchema,
  DigestSchema,
} from './adapter-package.js';

// Loopback HTTP development origins (`http://127.0.0.1[:port]` or `http://localhost[:port]`).
// Never accepted in production builds; used only when a development build explicitly opts in
// so local marketplace testing does not require port-443 TLS setup.
export function isLoopbackHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'http:' ||
      url.origin !== value ||
      (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') ||
      url.username !== '' ||
      url.password !== '' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== ''
    )
      return false;
    if (url.port !== '') {
      const port = Number(url.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// An adapter marketplace page may only *offer* a package: a canonical HTTPS URL (or a
// loopback HTTP URL in an explicit loopback dev build) plus display metadata. It never
// submits source and never a digest — the extension fetches and hashes the package itself,
// so a page cannot influence what is installed or what the review presents as verified.
export const AdapterOfferSchema = v.strictObject({
  type: v.literal('adapter.offer'),
  url: v.pipe(
    v.string(),
    v.maxLength(2048),
    v.check((value) => {
      try {
        const parsed = new URL(value);
        if (parsed.protocol === 'https:') return true;
        return isLoopbackHttpOrigin(parsed.origin);
      } catch {
        return false;
      }
    }),
  ),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  author: v.exactOptional(v.pipe(v.string(), v.maxLength(200))),
  version: v.exactOptional(v.pipe(v.string(), v.maxLength(100))),
});
export type AdapterOffer = v.InferOutput<typeof AdapterOfferSchema>;

// The only failure codes a marketplace page may ever see. The set is closed on purpose:
// a page must not be able to probe extension state (busy, permission, install list) by
// reading a code, and an unknown code is treated as an unconfirmed handoff.
export const ADAPTER_OFFER_FAILURE_CODES = [
  'INVALID_ARGUMENT',
  'ADAPTER_OFFER_REJECTED',
  'HOST_PERMISSION_REQUIRED',
  'ADAPTER_OFFER_BUSY',
  'ADAPTER_OFFER_RATE_LIMITED',
  'REQUEST_TIMEOUT',
  'ADAPTER_INTEGRITY_FAILED',
  'INTERNAL_ERROR',
] as const;
export const AdapterOfferFailureCodeSchema = v.picklist(
  ADAPTER_OFFER_FAILURE_CODES,
);
export type AdapterOfferFailureCode = v.InferOutput<
  typeof AdapterOfferFailureCodeSchema
>;
// The response carries the package's own name on success and nothing else: no review id,
// no package, no digest, no install state, no permission list, no stack, no fetch body.
export const AdapterOfferResponseSchema = v.variant('ok', [
  v.strictObject({
    ok: v.literal(true),
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  }),
  v.strictObject({ ok: v.literal(false), code: AdapterOfferFailureCodeSchema }),
]);
export type AdapterOfferResponse = v.InferOutput<
  typeof AdapterOfferResponseSchema
>;

// The whole download budget, covering fetch, stream reads, parsing and digesting. The
// page gives up slightly later so it observes the extension's own timed-out result
// instead of guessing from its own clock.
export const ADAPTER_OFFER_FETCH_TIMEOUT_MS = 10_000;
export const ADAPTER_OFFER_PAGE_TIMEOUT_MS = 15_000;
// Short read-only probe budget for a marketplace detail page checking whether the
// extension is installed and which version of that page's single adapter is present.
export const ADAPTER_STATUS_TIMEOUT_MS = 3_000;
// One staged download at a time, and one review slot: a new offer is refused while the
// user may still be looking at the previous one. Both are in-memory worker resources.
export const MAX_OFFER_IN_FLIGHT = 1;
export const MAX_PENDING_OFFERS = 1;
// The next download from a source may start no sooner than this after the last one
// actually started. A failure does not refund the interval.
export const OFFER_MIN_INTERVAL_MS = 10_000;
// A staged offer is reviewable for this long, and never longer because the panel
// opened it or re-reviewed it. Enforced on the worker's monotonic clock.
export const OFFER_TTL_MS = 600_000;

// Detail-page status query (marketplace-v2). The extension only answers for the exact
// adapterId whose detail/version page Chrome reports in sender.url, so a page cannot
// enumerate other installed adapters or probe extension state from non-detail routes.
export const AdapterStatusQuerySchema = v.strictObject({
  type: v.literal('adapter.status'),
  adapterId: AdapterIdSchema,
});
export type AdapterStatusQuery = v.InferOutput<typeof AdapterStatusQuerySchema>;

export const ADAPTER_STATUS_FAILURE_CODES = [
  'INVALID_ARGUMENT',
  'ADAPTER_OFFER_REJECTED',
  'INTERNAL_ERROR',
] as const;
export const AdapterStatusFailureCodeSchema = v.picklist(
  ADAPTER_STATUS_FAILURE_CODES,
);
export type AdapterStatusFailureCode = v.InferOutput<
  typeof AdapterStatusFailureCodeSchema
>;

export const InstalledAdapterStatusSchema = v.strictObject({
  version: AdapterVersionSchema,
  packageDigest: DigestSchema,
  enabled: v.boolean(),
});
export type InstalledAdapterStatus = v.InferOutput<
  typeof InstalledAdapterStatusSchema
>;

// Returns only minimal status for the single queried adapterId — never source,
// sourceDigest, revision, provenance, matches, tasks, or other installed adapters.
export const AdapterStatusResponseSchema = v.variant('ok', [
  v.strictObject({
    ok: v.literal(true),
    extensionVersion: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
    downloadPermission: v.boolean(),
    installed: v.nullable(InstalledAdapterStatusSchema),
  }),
  v.strictObject({
    ok: v.literal(false),
    code: AdapterStatusFailureCodeSchema,
  }),
]);
export type AdapterStatusResponse = v.InferOutput<
  typeof AdapterStatusResponseSchema
>;

// Open, extensionId-free window.postMessage bridge contract (EIP-6963-style) shared by
// the marketplace page, AgentTabset, and any open-source fork or compatible WebMCP client.
// The page never hardcodes a Chrome extension ID: each installed client injects an
// isolated-world bridge on `<origin>/adapters/*`, announces a per-page random `providerId`
// + its manifest `clientName`, and forwards only `adapter.status` and `adapter.offer`
// envelopes to its own background service worker.
export const MARKETPLACE_BRIDGE_CHANNEL = 'webmcp-marketplace-v1' as const;

const MarketplaceBridgeIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
);
const MarketplaceClientNameSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(120),
);

export const MarketplaceBridgeStatusRequestSchema = v.strictObject({
  channel: v.literal(MARKETPLACE_BRIDGE_CHANNEL),
  direction: v.literal('page-to-extension'),
  requestId: MarketplaceBridgeIdSchema,
  providerId: v.exactOptional(MarketplaceBridgeIdSchema),
  payload: AdapterStatusQuerySchema,
});
export type MarketplaceBridgeStatusRequest = v.InferOutput<
  typeof MarketplaceBridgeStatusRequestSchema
>;

export const MarketplaceBridgeOfferRequestSchema = v.strictObject({
  channel: v.literal(MARKETPLACE_BRIDGE_CHANNEL),
  direction: v.literal('page-to-extension'),
  requestId: MarketplaceBridgeIdSchema,
  providerId: v.exactOptional(MarketplaceBridgeIdSchema),
  payload: AdapterOfferSchema,
});
export type MarketplaceBridgeOfferRequest = v.InferOutput<
  typeof MarketplaceBridgeOfferRequestSchema
>;

export const MarketplaceBridgeRequestSchema = v.union([
  MarketplaceBridgeStatusRequestSchema,
  MarketplaceBridgeOfferRequestSchema,
]);
export type MarketplaceBridgeRequest = v.InferOutput<
  typeof MarketplaceBridgeRequestSchema
>;

export const MarketplaceBridgeStatusResponseSchema = v.strictObject({
  channel: v.literal(MARKETPLACE_BRIDGE_CHANNEL),
  direction: v.literal('extension-to-page'),
  requestId: MarketplaceBridgeIdSchema,
  providerId: MarketplaceBridgeIdSchema,
  clientName: MarketplaceClientNameSchema,
  payload: AdapterStatusResponseSchema,
});
export type MarketplaceBridgeStatusResponse = v.InferOutput<
  typeof MarketplaceBridgeStatusResponseSchema
>;

export const MarketplaceBridgeOfferResponseSchema = v.strictObject({
  channel: v.literal(MARKETPLACE_BRIDGE_CHANNEL),
  direction: v.literal('extension-to-page'),
  requestId: MarketplaceBridgeIdSchema,
  providerId: MarketplaceBridgeIdSchema,
  clientName: MarketplaceClientNameSchema,
  payload: AdapterOfferResponseSchema,
});
export type MarketplaceBridgeOfferResponse = v.InferOutput<
  typeof MarketplaceBridgeOfferResponseSchema
>;

export const MarketplaceBridgeReadyEventSchema = v.strictObject({
  channel: v.literal(MARKETPLACE_BRIDGE_CHANNEL),
  direction: v.literal('extension-to-page'),
  event: v.literal('ready'),
  providerId: MarketplaceBridgeIdSchema,
  clientName: MarketplaceClientNameSchema,
});
export type MarketplaceBridgeReadyEvent = v.InferOutput<
  typeof MarketplaceBridgeReadyEventSchema
>;

// Internal envelope sent from the extension's isolated-world marketplace content script
// to its own background service worker. The worker still treats `payload` as untrusted
// page input and validates Chrome's authoritative `sender.origin` / `sender.url`.
export const MarketplaceInternalBridgeRequestSchema = v.strictObject({
  type: v.literal('marketplace.bridge'),
  payload: v.union([AdapterStatusQuerySchema, AdapterOfferSchema]),
});
export type MarketplaceInternalBridgeRequest = v.InferOutput<
  typeof MarketplaceInternalBridgeRequestSchema
>;

const MarketplaceOriginSchema = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.check((value) => {
    try {
      const url = new URL(value);
      // A canonical, lowercase ASCII DNS origin on the default HTTPS port. Localhost,
      // IP literals, single labels and `.local` hosts are not shippable marketplace
      // origins, so they are rejected at the schema boundary too.
      return (
        url.protocol === 'https:' &&
        url.origin === value &&
        url.hostname.length <= 253 &&
        url.hostname.includes('.') &&
        !url.hostname.endsWith('.local') &&
        !/^[0-9.]+$/.test(url.hostname) &&
        url.hostname
          .split('.')
          .every((label) =>
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
          )
      );
    } catch {
      return false;
    }
  }),
);
export const AdapterPackagePathSchema = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.check((value) => value.startsWith('/packages/')),
);

// Builds the one package layout the extension accepts:
//   <origin>/packages/<adapterId>/<version>/<packageDigest>.json
// The result is compared against the raw offered URL, so a URL that only *normalizes*
// into this shape — percent-encoding, dot segments, repeated slashes, a trailing
// segment — is still refused.
export function adapterPackagePath(input: {
  adapterId: string;
  version: string;
  packageDigest: string;
}): string {
  return `/packages/${input.adapterId}/${input.version}/${input.packageDigest}.json`;
}
export function adapterPackageUrl(origin: string, packagePath: string): string {
  return `${origin}${packagePath}`;
}
// Parses an offered URL against a configured marketplace origin. `undefined` means the
// URL is not a package this build accepts; the caller must not widen it afterwards.
// Loopback HTTP origins are rejected unless `options.allowLoopback` is explicitly true.
export function parseAdapterPackageUrl(
  origin: string,
  value: string,
  options?: { allowLoopback?: boolean },
):
  | {
      origin: string;
      packagePath: string;
      adapterId: string;
      version: string;
      packageDigest: string;
    }
  | undefined {
  const loopback =
    options?.allowLoopback === true && isLoopbackHttpOrigin(origin);
  if (!loopback && !v.safeParse(MarketplaceOriginSchema, origin).success)
    return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.origin !== origin ||
    // For production HTTPS origins, an explicit port (even 443) is refused.
    // For explicit loopback dev origins, `url.origin !== origin` enforces the exact port.
    (!loopback && url.port !== '') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  )
    return undefined;
  // The URL parser removes dot segments, so `/a/../b/` and `/b/` produce the same
  // pathname. The raw string is therefore rejected before any normalization can make a
  // different server path look canonical, together with percent-encoding and
  // backslashes, which can also change what a server actually serves.
  if (value !== `${origin}${url.pathname}`) return undefined;
  if (/%|\\/u.test(url.pathname)) return undefined;
  const segments = url.pathname.split('/');
  if (segments.length !== 5 || segments[0] !== '' || segments[1] !== 'packages')
    return undefined;
  const [, , rawId, version, file] = segments;
  if (!rawId || !version || !file) return undefined;
  if (!file.endsWith('.json')) return undefined;
  const adapterId = rawId;
  const parsedId = v.safeParse(AdapterIdSchema, adapterId);
  const parsedVersion = v.safeParse(AdapterVersionSchema, version);
  const parsedDigest = v.safeParse(
    DigestSchema,
    file.slice(0, -'.json'.length),
  );
  if (!parsedId.success || !parsedVersion.success || !parsedDigest.success)
    return undefined;
  const packagePath = adapterPackagePath({
    adapterId: parsedId.output,
    version: parsedVersion.output,
    packageDigest: parsedDigest.output,
  });
  if (packagePath !== url.pathname) return undefined;
  return {
    origin,
    packagePath,
    adapterId: parsedId.output,
    version: parsedVersion.output,
    packageDigest: parsedDigest.output,
  };
}

// Recognizes a marketplace adapter detail or version page URL against the configured
// canonical marketplace origin:
//   <origin>/adapters/<adapterId>[/]
//   <origin>/adapters/<adapterId>/versions/<version>[/]
// Same-document `#fragment` is permitted for anchor navigation; query strings,
// credentials, explicit ports, dot segments, percent-encoding and backslashes are
// refused before normalization.
export function parseMarketplaceDetailUrl(
  origin: string,
  value: string,
  options?: { allowLoopback?: boolean },
): { origin: string; adapterId: AdapterId; version?: string } | undefined {
  const loopback =
    options?.allowLoopback === true && isLoopbackHttpOrigin(origin);
  if (!loopback && !v.safeParse(MarketplaceOriginSchema, origin).success)
    return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.origin !== origin ||
    (!loopback && url.port !== '') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== ''
  )
    return undefined;
  const withoutHash = value.split('#')[0] ?? '';
  if (withoutHash !== `${origin}${url.pathname}`) return undefined;
  if (/%|\\/u.test(url.pathname)) return undefined;
  const trimmed =
    url.pathname.length > 1 && url.pathname.endsWith('/')
      ? url.pathname.slice(0, -1)
      : url.pathname;
  const segments = trimmed.split('/');
  if (segments[0] !== '' || segments[1] !== 'adapters') return undefined;
  const rawId = segments[2];
  if (!rawId) return undefined;
  const parsedId = v.safeParse(AdapterIdSchema, rawId);
  if (!parsedId.success) return undefined;
  if (segments.length === 3) {
    return { origin, adapterId: parsedId.output };
  }
  if (segments.length === 5 && segments[3] === 'versions') {
    const rawVersion = segments[4];
    if (!rawVersion) return undefined;
    const parsedVersion = v.safeParse(AdapterVersionSchema, rawVersion);
    if (!parsedVersion.success) return undefined;
    return {
      origin,
      adapterId: parsedId.output,
      version: parsedVersion.output,
    };
  }
  return undefined;
}

export const CatalogSchema = v.object({
  schemaVersion: v.literal(1),
  entries: v.pipe(
    v.array(
      v.object({
        kind: v.picklist(['adapter', 'native']),
        status: v.picklist(['active', 'withdrawn', 'deprecated']),
        title: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
        domains: v.pipe(
          v.array(v.pipe(v.string(), v.maxLength(253))),
          v.maxLength(100),
        ),
        detail: v.exactOptional(
          v.object({ recommendedVersion: v.nullable(AdapterVersionSchema) }),
        ),
        detailPath: v.pipe(
          v.string(),
          v.regex(/^\/(adapters|sites)\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}\/$/),
        ),
      }),
    ),
    v.maxLength(5000),
  ),
});
export type Catalog = v.InferOutput<typeof CatalogSchema>;

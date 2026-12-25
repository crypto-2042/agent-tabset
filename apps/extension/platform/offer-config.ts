import {
  MAX_MARKETS,
  isHttpMarketOrigin,
  isLoopbackHttpOrigin,
} from '@agent-tabset/protocol';

// The single marketplace origin for a build, derived once and shared by the manifest
// match pattern, the CSP download entry and the worker's accepted-source set.
//
// The validator accepts an absent value for isolated test fixtures, or exactly one
// canonical HTTPS origin. A multi-value,
// wildcard-, path-, credential-, query- or fragment-bearing, non-default-port or
// non-HTTPS value fails the build rather than being quietly corrected or truncated to
// its first entry.
//
// The dev-market build opts into a single canonical loopback HTTP origin via
// `allowLoopback`.
// Settings can opt into HTTP independently of the build default.
const VARIABLE = 'AGENT_TABSET_OFFER_ORIGINS';

export interface OfferOriginOptions {
  allowHttp?: boolean;
  allowLoopback?: boolean;
}

export function parseOfferOrigin(
  raw: string | undefined,
  options?: OfferOriginOptions,
): string | undefined {
  const value = (raw ?? '').trim();
  if (value === '') return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${VARIABLE} is not a URL: ${value}`);
  }
  // Requiring the raw string to equal the serialized origin rejects a trailing slash,
  // a path, a query, a fragment, credentials, mixed case and a redundant default port
  // in one comparison, because each of those changes the serialization.
  if (url.origin !== value)
    throw new Error(
      `${VARIABLE} must be exactly one canonical origin such as https://market.example, received: ${value}`,
    );
  if (
    (options?.allowHttp && isHttpMarketOrigin(value)) ||
    (options?.allowLoopback && isLoopbackHttpOrigin(value))
  )
    return url.origin;
  if (url.protocol !== 'https:')
    throw new Error(`${VARIABLE} must use https:, received: ${value}`);
  if (url.port !== '')
    throw new Error(
      `${VARIABLE} must use the default HTTPS port, received: ${value}`,
    );
  const hostname = url.hostname;
  if (
    !hostname.includes('.') ||
    hostname.endsWith('.local') ||
    /^[0-9.]+$/.test(hostname) ||
    !hostname
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    throw new Error(
      `${VARIABLE} must be a canonical lowercase DNS name, not localhost, an IP literal, a single label or a .local host: ${value}`,
    );
  return url.origin;
}

export interface MarketSite {
  origin: string;
  enabled: boolean;
}

// The old list was a selection followed by history. Never authorize history
// just because Chrome still has a host grant for it.
export function restoreMarketSites(
  stored: unknown,
  legacy: unknown,
  fallback: string,
): MarketSite[] {
  const values: unknown = stored ?? legacy ?? [fallback];
  if (!Array.isArray(values) || values.length > MAX_MARKETS) return [];
  const sites: MarketSite[] = [];
  for (const value of values as unknown[]) {
    const site =
      stored === undefined
        ? { origin: value, enabled: sites.length === 0 }
        : value;
    if (
      !site ||
      typeof site !== 'object' ||
      !('origin' in site) ||
      !('enabled' in site)
    )
      return [];
    const { origin, enabled } = site;
    if (
      typeof origin !== 'string' ||
      typeof enabled !== 'boolean' ||
      sites.some((item) => item.origin === origin)
    )
      return [];
    try {
      if (parseOfferOrigin(origin, { allowHttp: true }) !== origin) return [];
    } catch {
      return [];
    }
    sites.push({ origin, enabled });
  }
  return sites;
}

// Chrome MV3 content_scripts match pattern scoped exclusively to the marketplace's
// adapter detail/version pages (`/adapters/*`). Explicit port numbers are stripped
// because Chrome content-script match patterns forbid ports; the content script and
// service worker still enforce the exact configured origin including any configured port.
export function offerContentScriptMatches(origin: string): string[] {
  const parsed = new URL(origin);
  return [`${parsed.protocol}//${parsed.hostname}/adapters/*`];
}

// Legacy match-pattern helper retained for reference/tests.
export function offerMatches(origin: string): string[] {
  return [`${origin}/*`];
}

// Host-permission pattern checked before a download can happen. Chrome host permissions
// forbid port numbers, so any explicit port is stripped while keeping the exact
// scheme and hostname (e.g. `http://127.0.0.1/*`).
export function offerPermissionPattern(origin: string): string {
  const parsed = new URL(origin);
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

// Resolves and cross-checks the build-configured marketplace origin against the runtime
// manifest's `content_scripts` matches so the worker and manifest cannot drift apart.
// Never throws: an unexpected manifest or invalid build constant fails closed.
export function resolveMarketplaceOrigin(input: {
  configuredOrigin: string;
  manifestMatches: readonly string[] | undefined;
  allowLoopback?: boolean;
}): string | undefined {
  if (!input.configuredOrigin) return undefined;
  let origin: string | undefined;
  try {
    origin = parseOfferOrigin(input.configuredOrigin, {
      allowLoopback: input.allowLoopback === true,
    });
  } catch {
    return undefined;
  }
  if (!origin) return undefined;
  const expected = offerContentScriptMatches(origin)[0];
  if (!expected || !input.manifestMatches?.includes(expected)) return undefined;
  return origin;
}

// Recovers a designated origin from an origin/* match list, re-validating it.
export function offerOriginFromManifest(
  matches: readonly string[] | undefined,
  options?: OfferOriginOptions,
): string | undefined {
  const [pattern] = matches ?? [];
  if (typeof pattern !== 'string' || !pattern.endsWith('/*')) return undefined;
  const origin = pattern.slice(0, -'/*'.length);
  try {
    return parseOfferOrigin(origin, options) === origin ? origin : undefined;
  } catch {
    return undefined;
  }
}

export function marketplaceCsp(origin: string | undefined): string {
  const connect = [
    'ws://127.0.0.1:*',
    'http://127.0.0.1:*',
    ...(origin
      ? [
          origin,
          'https://*/packages/',
          'https://*/catalog/v1/index.json',
          'http://*:*/packages/',
          'http://*:*/catalog/v1/index.json',
        ]
      : []),
  ];
  // Custom markets need only the catalog and immutable package paths. The worker checks the selected origin.
  return `script-src 'self'; object-src 'self'; connect-src ${connect.join(' ')}`;
}

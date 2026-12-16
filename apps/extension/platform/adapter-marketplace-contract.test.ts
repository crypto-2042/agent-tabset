import { describe, expect, it } from 'vitest';
import { adapterPackage } from '../../../tests/unit/adapter-support.js';
import {
  ADAPTER_OFFER_FAILURE_CODES,
  ADAPTER_OFFER_FETCH_TIMEOUT_MS,
  ADAPTER_OFFER_PAGE_TIMEOUT_MS,
  ADAPTER_STATUS_FAILURE_CODES,
  ADAPTER_STATUS_TIMEOUT_MS,
  AdapterOfferResponseSchema,
  AdapterOfferSchema,
  AdapterPanelRequestSchema,
  AdapterProvenanceSchema,
  AdapterStatusQuerySchema,
  AdapterStatusResponseSchema,
  ERROR_MESSAGES,
  MARKETPLACE_BRIDGE_CHANNEL,
  MAX_ADAPTER_PACKAGE_BYTES,
  MarketplaceBridgeOfferResponseSchema,
  MarketplaceBridgeReadyEventSchema,
  MarketplaceBridgeRequestSchema,
  MarketplaceBridgeStatusResponseSchema,
  MarketplaceInternalBridgeRequestSchema,
  OFFER_MIN_INTERVAL_MS,
  OFFER_TTL_MS,
  adapterDigests,
  adapterPackagePath,
  adapterPackageUrl,
  compareAdapterVersions,
  isLoopbackHttpOrigin,
  parse,
  parseAdapterPackageUrl,
  parseMarketplaceDetailUrl,
  safeParse,
  serializeAdapterBundle,
} from '@agent-tabset/protocol';

const origin = 'https://market.example';
const digest = 'a'.repeat(64);
const path = adapterPackagePath({
  adapterId: 'test-adapter',
  version: '0.2.0',
  packageDigest: digest,
});

describe('marketplace handoff wire contract', () => {
  it('publishes the response variant both projects bridge against', () => {
    expect(
      parse(AdapterOfferResponseSchema, { ok: true, name: 'Adapter' }),
    ).toEqual({ ok: true, name: 'Adapter' });
    for (const code of ADAPTER_OFFER_FAILURE_CODES)
      expect(parse(AdapterOfferResponseSchema, { ok: false, code })).toEqual({
        ok: false,
        code,
      });
    // Only the closed set, and never an extra field on either branch.
    expect(
      safeParse(AdapterOfferResponseSchema, {
        ok: false,
        code: 'TASK_NOT_FOUND',
      }).success,
    ).toBe(false);
    expect(
      safeParse(AdapterOfferResponseSchema, {
        ok: true,
        name: 'Adapter',
        packageDigest: digest,
      }).success,
    ).toBe(false);
    expect(
      safeParse(AdapterOfferResponseSchema, {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'x',
      }).success,
    ).toBe(false);
  });
  it('keeps the request envelope strict and unchanged', () => {
    const offer = {
      type: 'adapter.offer',
      url: adapterPackageUrl(origin, path),
      name: 'Adapter',
    };
    expect(parse(AdapterOfferSchema, offer)).toEqual(offer);
    for (const extra of [
      { source: 'code' },
      { packageDigest: digest },
      { taskId: digest },
      { origin: 'https://evil.example' },
      { approved: true },
    ])
      expect(
        safeParse(AdapterOfferSchema, { ...offer, ...extra }).success,
      ).toBe(false);
  });
  it('freezes the timing and capacity constants two repositories share', () => {
    expect(ADAPTER_OFFER_FETCH_TIMEOUT_MS).toBe(10_000);
    expect(ADAPTER_OFFER_PAGE_TIMEOUT_MS).toBe(15_000);
    expect(OFFER_MIN_INTERVAL_MS).toBe(10_000);
    expect(OFFER_TTL_MS).toBe(600_000);
    expect(MAX_ADAPTER_PACKAGE_BYTES).toBe(512 * 1024 - 8192);
    // The rate-limited message is the exact fixed text the website maps.
    expect(ERROR_MESSAGES['ADAPTER_OFFER_RATE_LIMITED']).toBe(
      'Wait before sending another adapter offer.',
    );
    expect(ERROR_MESSAGES['ADAPTER_OFFER_BUSY']).toBe(
      'An adapter offer is already pending. Review or dismiss it in the Side Panel.',
    );
    expect(ERROR_MESSAGES['ADAPTER_OFFER_EXPIRED']).toBe(
      'The adapter offer expired or changed. Send it again and review it in the Side Panel.',
    );
  });
  it('binds the offer review protocol to identity only', () => {
    expect(
      parse(AdapterPanelRequestSchema, {
        method: 'adapter.offer_review',
        offerId: '11111111-1111-4111-8111-111111111111',
      }),
    ).toBeDefined();
    expect(
      parse(AdapterPanelRequestSchema, {
        method: 'adapter.offer_commit',
        reviewId: '22222222-2222-4222-8222-222222222222',
        reviewedDigest: digest,
      }),
    ).toBeDefined();
    expect(
      parse(AdapterPanelRequestSchema, {
        method: 'adapter.offer_dismiss',
        offerId: '11111111-1111-4111-8111-111111111111',
      }),
    ).toBeDefined();
    // A commit cannot carry a package, an origin or an install mode back to the worker.
    for (const extra of [
      { package: adapterPackage },
      { provenance: { kind: 'marketplace', origin, packagePath: path } },
      { expected: { revision: digest, packageDigest: digest, enabled: true } },
      { mode: 'install' },
    ])
      expect(
        safeParse(AdapterPanelRequestSchema, {
          method: 'adapter.offer_commit',
          reviewId: '22222222-2222-4222-8222-222222222222',
          reviewedDigest: digest,
          ...extra,
        }).success,
      ).toBe(false);
    // Dismiss carries no fields at all beyond the offer it names.
    expect(
      safeParse(AdapterPanelRequestSchema, { method: 'adapter.offer_dismiss' })
        .success,
    ).toBe(false);
  });
  it('restricts provenance to the three recorded kinds', () => {
    for (const value of [
      { kind: 'unknown' },
      { kind: 'local-import' },
      { kind: 'marketplace', origin, packagePath: path },
    ])
      expect(parse(AdapterProvenanceSchema, value)).toEqual(value);
    for (const value of [
      { kind: 'marketplace', origin, packagePath: path, author: 'x' },
      { kind: 'signed', origin, packagePath: path },
      { kind: 'marketplace' },
      { kind: 'unknown', origin },
    ])
      expect(safeParse(AdapterProvenanceSchema, value).success).toBe(false);
  });
});

describe('canonical digest vectors', () => {
  it('hashes the package and source independently of file bytes', async () => {
    const pack = parse(
      (await import('@agent-tabset/protocol')).AdapterPackageSchema,
      adapterPackage,
    );
    const first = await adapterDigests(pack);
    expect(first.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.packageDigest).toMatch(/^[0-9a-f]{64}$/);
    // Defaults are normalized before hashing, so an omitted field cannot change identity.
    const withDefaults = {
      ...pack,
      manifest: { ...pack.manifest, excludeMatches: [] },
    };
    expect(await adapterDigests(withDefaults)).toEqual(first);
    // A one-byte source change moves the source digest and therefore the package digest.
    const changed = { ...pack, source: `${pack.source} ` };
    const second = await adapterDigests(changed);
    expect(second.sourceDigest).not.toBe(first.sourceDigest);
    expect(second.packageDigest).not.toBe(first.packageDigest);
    // The canonical digest is not the hash of the serialized file bytes.
    const text = serializeAdapterBundle(pack);
    const fileHash = Array.from(
      new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
      ),
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('');
    expect(fileHash).not.toBe(first.packageDigest);
  });
});

describe('package URL grammar', () => {
  it('round-trips the canonical path and refuses everything else', () => {
    const url = adapterPackageUrl(origin, path);
    expect(parseAdapterPackageUrl(origin, url)).toMatchObject({
      origin,
      packagePath: path,
      adapterId: 'test-adapter',
      version: '0.2.0',
      packageDigest: digest,
    });
    for (const candidate of [
      url.replace('https://', 'http://'),
      url.replace(origin, 'https://evil.example'),
      `${url}?`,
      `${url}#x`,
      url.replace('/packages/', '/packages//'),
      url.replace('/packages/', '/Packages/'),
      url.replace('test-adapter', 'Test-Adapter'),
      url.replace('/0.2.0/', '/0.2/'),
      url.replace('.json', ''),
      url.replace('.json', '.JSON'),
      `https://user@market.example${path}`,
      `https://market.example:443${path}`,
      url.replace('/packages/', '/packages/./'),
    ])
      expect(
        parseAdapterPackageUrl(origin, candidate),
        candidate,
      ).toBeUndefined();
  });
  it('refuses a non-canonical configured origin', () => {
    for (const bad of [
      'https://localhost',
      'https://127.0.0.1',
      'https://10.0.0.1',
      'https://intranet',
      'https://market.local',
      'https://Market.example',
      'https://market.example/',
      'https://market.example:8443',
      'http://market.example',
    ])
      expect(
        parseAdapterPackageUrl(bad, adapterPackageUrl(bad, path)),
        bad,
      ).toBeUndefined();
  });
});

describe('marketplace v2 detail-page status contract', () => {
  it('validates status query, closed response shape and version comparison', () => {
    expect(ADAPTER_STATUS_TIMEOUT_MS).toBe(3_000);
    expect(
      parse(AdapterStatusQuerySchema, {
        type: 'adapter.status',
        adapterId: 'test-adapter',
      }),
    ).toEqual({ type: 'adapter.status', adapterId: 'test-adapter' });
    expect(
      safeParse(AdapterStatusQuerySchema, {
        type: 'adapter.status',
        adapterId: 'test-adapter',
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      parse(AdapterStatusResponseSchema, {
        ok: true,
        extensionVersion: '0.7.0',
        downloadPermission: true,
        installed: null,
      }),
    ).toEqual({
      ok: true,
      extensionVersion: '0.7.0',
      downloadPermission: true,
      installed: null,
    });
    expect(
      parse(AdapterStatusResponseSchema, {
        ok: true,
        extensionVersion: '0.7.0',
        downloadPermission: false,
        installed: {
          version: '1.2.3',
          packageDigest: digest,
          enabled: true,
        },
      }),
    ).toBeDefined();
    for (const code of ADAPTER_STATUS_FAILURE_CODES) {
      expect(parse(AdapterStatusResponseSchema, { ok: false, code })).toEqual({
        ok: false,
        code,
      });
    }
    // Reject extra fields such as source, revision, provenance or unknown codes.
    expect(
      safeParse(AdapterStatusResponseSchema, {
        ok: true,
        extensionVersion: '0.7.0',
        downloadPermission: true,
        installed: {
          version: '1.2.3',
          packageDigest: digest,
          enabled: true,
          source: 'code',
        },
      }).success,
    ).toBe(false);
    expect(
      safeParse(AdapterStatusResponseSchema, {
        ok: false,
        code: 'HOST_PERMISSION_REQUIRED',
      }).success,
    ).toBe(false);

    expect(compareAdapterVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareAdapterVersions('1.2.0', '1.10.0')).toBe(-1);
    expect(compareAdapterVersions('2.0.0', '1.99.99')).toBe(1);
    expect(() => compareAdapterVersions('1.0', '1.0.0')).toThrow();
  });

  it('recognizes only canonical marketplace adapter detail and version URLs', () => {
    expect(
      parseMarketplaceDetailUrl(origin, `${origin}/adapters/test-adapter/`),
    ).toEqual({ origin, adapterId: 'test-adapter' });
    expect(
      parseMarketplaceDetailUrl(origin, `${origin}/adapters/test-adapter`),
    ).toEqual({ origin, adapterId: 'test-adapter' });
    expect(
      parseMarketplaceDetailUrl(
        origin,
        `${origin}/adapters/test-adapter/#usage`,
      ),
    ).toEqual({ origin, adapterId: 'test-adapter' });
    expect(
      parseMarketplaceDetailUrl(
        origin,
        `${origin}/adapters/test-adapter/versions/1.2.3/`,
      ),
    ).toEqual({ origin, adapterId: 'test-adapter', version: '1.2.3' });
    for (const rejected of [
      `${origin}/`,
      `${origin}/sites/test-site/`,
      `${origin}/adapters/`,
      `${origin}/adapters/Test-Adapter/`,
      `${origin}/adapters/test-adapter/extra/`,
      `${origin}/adapters/test-adapter/versions/1.2/`,
      `${origin}/adapters/test-adapter/?q=1`,
      `${origin}/adapters/../adapters/test-adapter/`,
      `${origin}/adapters/%74est-adapter/`,
      `https://evil.example/adapters/test-adapter/`,
      `https://market.example:443/adapters/test-adapter/`,
      `http://market.example/adapters/test-adapter/`,
    ]) {
      expect(
        parseMarketplaceDetailUrl(origin, rejected),
        rejected,
      ).toBeUndefined();
    }
  });

  it('supports opt-in loopback HTTP dev origins without relaxing production defaults', () => {
    const loopback = 'http://127.0.0.1:4173';
    expect(isLoopbackHttpOrigin(loopback)).toBe(true);
    expect(isLoopbackHttpOrigin('http://localhost:4173')).toBe(true);
    expect(isLoopbackHttpOrigin('http://192.168.1.5:4173')).toBe(false);
    expect(isLoopbackHttpOrigin('http://market.example')).toBe(false);
    expect(isLoopbackHttpOrigin('https://127.0.0.1:4173')).toBe(false);
    expect(isLoopbackHttpOrigin('http://127.0.0.1:80')).toBe(false);

    const loopbackPkgUrl = adapterPackageUrl(loopback, path);
    // Default parsing keeps rejecting loopback HTTP so production and upstream
    // equivalence checks remain unchanged.
    expect(parseAdapterPackageUrl(loopback, loopbackPkgUrl)).toBeUndefined();
    expect(
      parseMarketplaceDetailUrl(loopback, `${loopback}/adapters/test-adapter/`),
    ).toBeUndefined();

    // Explicit allowLoopback accepts exact port and still rejects mismatched ports,
    // dot segments, percent-encoding and non-loopback HTTP.
    expect(
      parseAdapterPackageUrl(loopback, loopbackPkgUrl, { allowLoopback: true }),
    ).toMatchObject({
      origin: loopback,
      packagePath: path,
      adapterId: 'test-adapter',
      version: '0.2.0',
      packageDigest: digest,
    });
    expect(
      parseAdapterPackageUrl(
        loopback,
        adapterPackageUrl('http://127.0.0.1:4174', path),
        { allowLoopback: true },
      ),
    ).toBeUndefined();
    expect(
      parseAdapterPackageUrl(
        'http://market.example',
        adapterPackageUrl('http://market.example', path),
        { allowLoopback: true },
      ),
    ).toBeUndefined();
    expect(
      parseMarketplaceDetailUrl(
        loopback,
        `${loopback}/adapters/test-adapter/versions/0.2.0/`,
        { allowLoopback: true },
      ),
    ).toEqual({
      origin: loopback,
      adapterId: 'test-adapter',
      version: '0.2.0',
    });
    expect(
      parseMarketplaceDetailUrl(
        loopback,
        'http://127.0.0.1:4174/adapters/test-adapter/',
        { allowLoopback: true },
      ),
    ).toBeUndefined();
  });

  it('validates the extensionId-free window.postMessage bridge envelopes', () => {
    expect(MARKETPLACE_BRIDGE_CHANNEL).toBe('webmcp-marketplace-v1');
    const statusReq = parse(MarketplaceBridgeRequestSchema, {
      channel: MARKETPLACE_BRIDGE_CHANNEL,
      direction: 'page-to-extension',
      requestId: 'req-1',
      payload: { type: 'adapter.status', adapterId: 'test-adapter' },
    });
    expect(statusReq.payload.type).toBe('adapter.status');

    const offerReq = parse(MarketplaceBridgeRequestSchema, {
      channel: MARKETPLACE_BRIDGE_CHANNEL,
      direction: 'page-to-extension',
      requestId: 'req-2',
      providerId: 'prov-1',
      payload: {
        type: 'adapter.offer',
        url: adapterPackageUrl(origin, path),
        name: 'Adapter',
      },
    });
    expect(offerReq.payload.type).toBe('adapter.offer');

    expect(
      parse(MarketplaceBridgeStatusResponseSchema, {
        channel: MARKETPLACE_BRIDGE_CHANNEL,
        direction: 'extension-to-page',
        requestId: 'req-1',
        providerId: 'prov-1',
        clientName: 'AgentTabset',
        payload: {
          ok: true,
          extensionVersion: '0.7.0',
          downloadPermission: true,
          installed: null,
        },
      }),
    ).toBeDefined();

    expect(
      parse(MarketplaceBridgeOfferResponseSchema, {
        channel: MARKETPLACE_BRIDGE_CHANNEL,
        direction: 'extension-to-page',
        requestId: 'req-2',
        providerId: 'prov-1',
        clientName: 'AgentTabset',
        payload: { ok: true, name: 'Adapter' },
      }),
    ).toBeDefined();

    expect(
      parse(MarketplaceBridgeReadyEventSchema, {
        channel: MARKETPLACE_BRIDGE_CHANNEL,
        direction: 'extension-to-page',
        event: 'ready',
        providerId: 'prov-1',
        clientName: 'AgentTabset',
      }),
    ).toBeDefined();

    expect(
      parse(MarketplaceInternalBridgeRequestSchema, {
        type: 'marketplace.bridge',
        payload: { type: 'adapter.status', adapterId: 'test-adapter' },
      }),
    ).toBeDefined();

    // Reject wrong channel, wrong direction, or unexpected fields such as extensionId.
    expect(
      safeParse(MarketplaceBridgeRequestSchema, {
        channel: 'wrong-channel',
        direction: 'page-to-extension',
        requestId: 'req-1',
        payload: { type: 'adapter.status', adapterId: 'test-adapter' },
      }).success,
    ).toBe(false);
    expect(
      safeParse(MarketplaceBridgeStatusResponseSchema, {
        channel: MARKETPLACE_BRIDGE_CHANNEL,
        direction: 'extension-to-page',
        requestId: 'req-1',
        providerId: 'prov-1',
        clientName: 'AgentTabset',
        extensionId: 'a'.repeat(32),
        payload: {
          ok: true,
          extensionVersion: '0.7.0',
          downloadPermission: true,
          installed: null,
        },
      }).success,
    ).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OfferPipeline,
  offerFailureCode,
  queryMarketplaceAdapterStatus,
} from '../runtime/offers.js';
import { AdapterIdSchema, RuntimeFailure } from '@agent-tabset/protocol';
import {
  ADAPTER_OFFER_FETCH_TIMEOUT_MS,
  ADAPTER_OFFER_PAGE_TIMEOUT_MS,
  MAX_ADAPTER_PACKAGE_BYTES,
  OFFER_MIN_INTERVAL_MS,
  OFFER_TTL_MS,
  AdapterOfferSchema,
  AdapterPackageSchema,
  adapterDigests,
  adapterPackagePath,
  parse,
  parseAdapterPackageUrl,
  serializeAdapterBundle,
} from '../../../packages/protocol/src/index.js';

const origin = 'https://market.example';
const packageDigest = 'a'.repeat(64);
const bundle = serializeAdapterBundle(
  parse(AdapterPackageSchema, {
    manifest: {
      schemaVersion: 1,
      id: 'offered-adapter',
      name: 'Offered adapter',
      version: '1.0.0',
      matches: ['https://example.com/*'],
      excludeMatches: [],
      tools: [{ name: 'read_title', risk: 'READ' }],
      entry: 'index.js',
    },
    source: 'globalThis.__offered = true;',
  }),
);

// A clock the test drives, so deadlines and rate limits are exercised without waiting.
class TestClock {
  value = 1000;
  now(): number {
    return this.value;
  }
}
function respond(
  body: string,
  init: { status?: number; type?: string; length?: string } = {},
) {
  return Promise.resolve(
    new Response(body, {
      status: init.status ?? 200,
      headers: {
        'content-type': init.type ?? 'application/json',
        ...(init.length ? { 'content-length': init.length } : {}),
      },
    }),
  );
}
const pack = parse(AdapterPackageSchema, JSON.parse(bundle));
// The digest of the serialized bundle, so the offered path and its content agree.
const fixture = { digest: '', url: '' };
fixture.digest = (await adapterDigests(pack)).packageDigest;
fixture.url = `${origin}${adapterPackagePath({
  adapterId: 'offered-adapter',
  version: '1.0.0',
  packageDigest: fixture.digest,
})}`;

function pipeline(
  options: {
    allowed?: boolean;
    permission?: boolean;
    clock?: TestClock;
    body?: string;
    init?: { status?: number; type?: string; length?: string };
    code?: string;
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
  } = {},
) {
  const clock = options.clock ?? new TestClock();
  const fetchMock = vi.fn(
    options.fetch ??
      (() => respond(options.body ?? bundle, options.init ?? {})),
  );
  const offers: OfferPipeline = new OfferPipeline({
    // Mirrors the worker wiring: the predicate reads the pipeline's own allowed set.
    isAllowedSource: (candidate: string): boolean =>
      offers.allowedSource(candidate),
    hasDownloadPermission: () => Promise.resolve(options.permission ?? true),
    fetch: fetchMock,
    now: () => clock.now(),
  });
  offers.allowSources(options.allowed === false ? [] : [origin]);
  return { offers, fetchMock, clock };
}
const request = (url = fixture.url) =>
  parse(AdapterOfferSchema, {
    type: 'adapter.offer',
    url,
    name: 'Offered adapter',
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('marketplace offer download', () => {
  it('stages a validated package without installing or executing it', async () => {
    const { offers, fetchMock } = pipeline();
    const accepted = await offers.accept({ offer: request(), origin });
    expect(accepted.name).toBe('Offered adapter');
    expect(accepted.offerId).toMatch(/^[0-9a-f-]{36}$/);
    // Fetch is constrained: no redirects, no credentials, no cache, no referrer.
    expect(fetchMock).toHaveBeenCalledWith(
      fixture.url,
      expect.objectContaining({
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      }),
    );
    const pending = offers.current();
    expect(pending?.packageDigest).toBe(fixture.digest);
    expect(pending?.provenance).toEqual({
      kind: 'marketplace',
      origin,
      packagePath: `/packages/offered-adapter/1.0.0/${fixture.digest}.json`,
    });
    expect(pending?.expiresAt).toBeGreaterThan(Date.now() - 1000);
  });
  it('refuses a URL that is not exactly the configured package layout', async () => {
    const { offers, fetchMock } = pipeline();
    const digest = fixture.digest;
    const rejected: string[] = [
      `http://market.example/packages/offered-adapter/1.0.0/${digest}.json`,
      `https://evil.example/packages/offered-adapter/1.0.0/${digest}.json`,
      `${origin}/packages/offered-adapter/1.0.0/${digest}.json?x=1`,
      `${origin}/packages/offered-adapter/1.0.0/${digest}.json#f`,
      `${origin}/packages/Offered-Adapter/1.0.0/${digest}.json`,
      `${origin}/packages/offered-adapter/1.0.0/${digest}.json/extra`,
      `${origin}/packages/offered-adapter/1.0.0/${digest}`,
      `${origin}/packages/offered-adapter/../offered-adapter/1.0.0/${digest}.json`,
      `${origin}/packages/offered-adapter/1.0.0/%61${digest.slice(1)}.json`,
      `https://user:pass@market.example/packages/offered-adapter/1.0.0/${digest}.json`,
      `https://market.example:8443/packages/offered-adapter/1.0.0/${digest}.json`,
    ];
    for (const url of rejected) {
      // Each non-canonical URL is refused before any network call is attempted.
      expect(parseAdapterPackageUrl(origin, url), url).toBeUndefined();
      await expect(
        offers.accept({ offer: request(url), origin }),
      ).rejects.toHaveProperty('code', 'ADAPTER_OFFER_REJECTED');
    }
    // A non-web package URL never reaches the worker at all: the envelope schema
    // rejects it before sender or origin checks run.
    expect(() =>
      request(
        'ftp://market.example/packages/offered-adapter/1.0.0/' +
          digest +
          '.json',
      ),
    ).toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('refuses an offer when the origin is not the build-designated source', async () => {
    const { offers, fetchMock } = pipeline({ allowed: false });
    await expect(
      offers.accept({ offer: request(), origin }),
    ).rejects.toHaveProperty('code', 'ADAPTER_OFFER_REJECTED');
    // An unconfigured fixture designates nothing, so every origin is refused.
    const bare = pipeline();
    bare.offers.allowSources([]);
    await expect(
      bare.offers.accept({ offer: request(), origin }),
    ).rejects.toHaveProperty('code', 'ADAPTER_OFFER_REJECTED');
    await expect(
      bare.offers.accept({ offer: request(), origin: 'https://other.example' }),
    ).rejects.toHaveProperty('code', 'ADAPTER_OFFER_REJECTED');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bare.fetchMock).not.toHaveBeenCalled();
  });
  it('requires the current download grant and rechecks it after fetching', async () => {
    const missing = pipeline({ permission: false });
    await expect(
      missing.offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'HOST_PERMISSION_REQUIRED' });
    expect(missing.fetchMock).not.toHaveBeenCalled();
    // A grant revoked while the download was in flight cannot publish a pending item.
    let granted = true;
    const offers = new OfferPipeline({
      isAllowedSource: () => true,
      hasDownloadPermission: () => Promise.resolve(granted),
      fetch: () => {
        granted = false;
        return respond(bundle);
      },
      now: () => 0,
    });
    offers.allowSources([origin]);
    await expect(
      offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'HOST_PERMISSION_REQUIRED' });
    expect(offers.current()).toBeUndefined();
  });
  it.each([
    [
      'a non-200 status',
      { init: { status: 404 }, code: 'ADAPTER_OFFER_REJECTED' },
    ],
    [
      'an opaque response',
      { init: { type: 'opaque' }, code: 'INVALID_ARGUMENT' },
    ],
    [
      'a non-JSON content type',
      { init: { type: 'text/html' }, code: 'INVALID_ARGUMENT' },
    ],
    [
      'a declared length beyond the limit',
      {
        init: { length: String(MAX_ADAPTER_PACKAGE_BYTES + 1) },
        code: 'INVALID_ARGUMENT',
      },
    ],
    [
      'a malformed package',
      { body: '{"manifest":{}}', code: 'ADAPTER_OFFER_REJECTED' },
    ],
  ])('rejects %s without staging anything', async (_label, options) => {
    const { offers } = pipeline(options);
    await expect(
      offers.accept({ offer: request(), origin }),
    ).rejects.toHaveProperty('code', options.code ?? 'INVALID_ARGUMENT');
    expect(offers.current()).toBeUndefined();
  });
  it('rejects a package that is not the one the path names', async () => {
    // Same content, but the path claims the version of a different revision.
    const shifted = parse(AdapterPackageSchema, {
      manifest: { ...pack.manifest, version: '2.0.0' },
      source: pack.source,
    });
    const other = adapterPackagePath({
      adapterId: 'offered-adapter',
      version: '1.0.0',
      packageDigest: (await adapterDigests(shifted)).packageDigest,
    });
    const { offers } = pipeline();
    await expect(
      offers.accept({ offer: request(`${origin}${other}`), origin }),
    ).rejects.toMatchObject({ code: 'ADAPTER_INTEGRITY_FAILED' });
    expect(offers.current()).toBeUndefined();
  });
});

describe('single-slot, rate limit and expiry', () => {
  it('refuses a second offer while one is staged, even for the same URL', async () => {
    const { offers } = pipeline();
    await offers.accept({ offer: request(), origin });
    await expect(
      offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'ADAPTER_OFFER_BUSY' });
    // Dismissing frees the slot; the interval still has to elapse.
    offers.dismiss(offers.current()?.offerId ?? '');
    await expect(
      offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'ADAPTER_OFFER_RATE_LIMITED' });
  });
  it('reserves the only download slot before awaiting the network', async () => {
    let release: (value: Response) => void = () => {};
    const offers = new OfferPipeline({
      isAllowedSource: () => true,
      hasDownloadPermission: () => Promise.resolve(true),
      fetch: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
      now: () => 0,
    });
    offers.allowSources([origin]);
    const first = offers.accept({ offer: request(), origin });
    await expect(
      offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'ADAPTER_OFFER_BUSY' });
    release(await respond(bundle));
    await expect(first).resolves.toBeDefined();
  });
  it('starts the rate-limit interval when a download begins and never refunds it', async () => {
    const clock = new TestClock();
    const { offers } = pipeline({ clock });
    await offers.accept({ offer: request(), origin });
    offers.dismiss(offers.current()?.offerId ?? '');
    clock.value += OFFER_MIN_INTERVAL_MS - 1;
    await expect(
      offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'ADAPTER_OFFER_RATE_LIMITED' });
    clock.value += 1;
    await expect(
      offers.accept({ offer: request(), origin }),
    ).resolves.toBeDefined();
    // A failed download also consumes the interval.
    const failing = pipeline({
      clock,
      init: { status: 500 },
    });
    await expect(
      failing.offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'ADAPTER_OFFER_REJECTED' });
    await expect(
      failing.offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'ADAPTER_OFFER_RATE_LIMITED' });
  });
  it('expires a staged offer on the worker clock and invalidates its review', async () => {
    const clock = new TestClock();
    const { offers } = pipeline({ clock });
    await offers.accept({ offer: request(), origin });
    const offerId = offers.current()?.offerId ?? '';
    const review = offers.review_(offerId, null);
    clock.value += OFFER_TTL_MS - 1;
    expect(offers.current()?.offerId).toBe(offerId);
    clock.value += 1;
    expect(offers.current()).toBeUndefined();
    expect(offers.currentReview()).toBeUndefined();
    expect(() => offers.takeReview(review.reviewId)).toThrowError(
      expect.objectContaining({ code: 'ADAPTER_OFFER_EXPIRED' }),
    );
  });
  it('keeps the offer deadline when it is reviewed again', async () => {
    const clock = new TestClock();
    const { offers } = pipeline({ clock });
    await offers.accept({ offer: request(), origin });
    const first = offers.review_(offers.current()?.offerId ?? '', null);
    clock.value += 1000;
    const second = offers.review_(first.offerId, null);
    expect(second.expiresAt).toBe(first.expiresAt);
    expect(second.reviewId).not.toBe(first.reviewId);
    expect(() => offers.takeReview(first.reviewId)).toThrowError(
      expect.objectContaining({ code: 'ADAPTER_OFFER_EXPIRED' }),
    );
  });
  it('binds the timeout budget and the page wait as shared constants', () => {
    expect(ADAPTER_OFFER_FETCH_TIMEOUT_MS).toBe(10_000);
    expect(ADAPTER_OFFER_PAGE_TIMEOUT_MS).toBe(15_000);
  });
  it('maps only the closed set of codes onto a page-visible failure', () => {
    expect(offerFailureCode(new RuntimeFailure('ADAPTER_OFFER_BUSY'))).toBe(
      'ADAPTER_OFFER_BUSY',
    );
    expect(offerFailureCode(new RuntimeFailure('TASK_NOT_FOUND'))).toBe(
      'INTERNAL_ERROR',
    );
    expect(offerFailureCode(new Error('boom'))).toBe('INTERNAL_ERROR');
  });

  it('sweeps an expired staged offer before accepting a new one', async () => {
    const clock = new TestClock();
    const { offers } = pipeline({ clock });
    await offers.accept({ offer: request(), origin });
    clock.value += OFFER_TTL_MS + OFFER_MIN_INTERVAL_MS + 1;
    const accepted = await offers.accept({ offer: request(), origin });
    expect(accepted.name).toBe('Offered adapter');
  });
});

describe('package URL grammar', () => {
  it('accepts only the canonical package path', () => {
    const path = `/packages/offered-adapter/1.0.0/${packageDigest}.json`;
    expect(parseAdapterPackageUrl(origin, `${origin}${path}`)).toEqual({
      origin,
      packagePath: path,
      adapterId: 'offered-adapter',
      version: '1.0.0',
      packageDigest,
    });
    expect(parseAdapterPackageUrl(origin, `${origin}${path}/`)).toBeUndefined();
    expect(parseAdapterPackageUrl(origin, path)).toBeUndefined();
    // A non-shippable origin never authorizes a download.
    for (const bad of [
      'https://localhost',
      'https://127.0.0.1',
      'https://intranet',
      'https://market.local',
      'http://market.example',
      'https://market.example/',
    ])
      expect(parseAdapterPackageUrl(bad, `${bad}${path}`)).toBeUndefined();
  });
});

describe('marketplace detail-page status query', () => {
  const adapterId = parse(AdapterIdSchema, 'offered-adapter');
  const otherId = parse(AdapterIdSchema, 'other-adapter');

  it('returns installed status only when sender.url is that adapter detail or version page', async () => {
    const findInstalled = vi.fn(() =>
      Promise.resolve({
        version: '1.0.0',
        packageDigest: fixture.digest,
        enabled: true,
      }),
    );
    const notFound = await queryMarketplaceAdapterStatus({
      isAllowedSource: (candidate) => candidate === origin,
      senderOrigin: origin,
      senderUrl: `${origin}/adapters/offered-adapter/`,
      adapterId,
      extensionVersion: '0.7.0',
      hasDownloadPermission: () => Promise.resolve(false),
      findInstalled: () => Promise.resolve(undefined),
    });
    expect(notFound).toEqual({
      ok: true,
      extensionVersion: '0.7.0',
      downloadPermission: false,
      installed: null,
    });

    const installed = await queryMarketplaceAdapterStatus({
      isAllowedSource: (candidate) => candidate === origin,
      senderOrigin: origin,
      senderUrl: `${origin}/adapters/offered-adapter/versions/1.0.0/`,
      adapterId,
      extensionVersion: '0.7.0',
      hasDownloadPermission: () => Promise.resolve(true),
      findInstalled,
    });
    expect(installed).toEqual({
      ok: true,
      extensionVersion: '0.7.0',
      downloadPermission: true,
      installed: {
        version: '1.0.0',
        packageDigest: fixture.digest,
        enabled: true,
      },
    });
    expect(findInstalled).toHaveBeenCalledWith(adapterId);
  });

  it('refuses enumeration from non-detail pages, mismatched adapterId, or foreign origins', async () => {
    const findInstalled = vi.fn(() => Promise.resolve(undefined));
    for (const candidate of [
      { senderOrigin: origin, senderUrl: `${origin}/`, id: adapterId },
      {
        senderOrigin: origin,
        senderUrl: `${origin}/sites/offered-adapter/`,
        id: adapterId,
      },
      {
        senderOrigin: origin,
        senderUrl: `${origin}/adapters/other-adapter/`,
        id: adapterId,
      },
      {
        senderOrigin: origin,
        senderUrl: `${origin}/adapters/offered-adapter/`,
        id: otherId,
      },
      {
        senderOrigin: 'https://evil.example',
        senderUrl: 'https://evil.example/adapters/offered-adapter/',
        id: adapterId,
      },
    ]) {
      const response = await queryMarketplaceAdapterStatus({
        isAllowedSource: (source) => source === origin,
        senderOrigin: candidate.senderOrigin,
        senderUrl: candidate.senderUrl,
        adapterId: candidate.id,
        extensionVersion: '0.7.0',
        hasDownloadPermission: () => Promise.resolve(true),
        findInstalled,
      });
      expect(response).toEqual({ ok: false, code: 'ADAPTER_OFFER_REJECTED' });
    }
    expect(findInstalled).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.1:4173',
    'http://192.168.1.5:4173',
    'http://market.example:4173',
  ])('binds offers and status to %s', async (market) => {
    const packageUrl = `${market}${adapterPackagePath({
      adapterId: 'offered-adapter',
      version: '1.0.0',
      packageDigest: fixture.digest,
    })}`;
    const offers = new OfferPipeline({
      isAllowedSource: (candidate) => candidate === market,
      hasDownloadPermission: () => Promise.resolve(true),
      fetch: () => respond(bundle),
      now: () => 1000,
      allowHttp: true,
    });
    offers.allowSources([market]);
    await expect(
      offers.accept({
        offer: request(packageUrl.replace(':4173', ':4174')),
        origin: market,
      }),
    ).rejects.toHaveProperty('code', 'ADAPTER_OFFER_REJECTED');
    const accepted = await offers.accept({
      offer: request(packageUrl),
      origin: market,
    });
    expect(accepted.name).toBe('Offered adapter');
    expect(offers.current()?.provenance).toEqual({
      kind: 'marketplace',
      origin: market,
      packagePath: `/packages/offered-adapter/1.0.0/${fixture.digest}.json`,
    });

    const status = await queryMarketplaceAdapterStatus({
      isAllowedSource: (candidate) => candidate === market,
      senderOrigin: market,
      senderUrl: `${market}/adapters/offered-adapter/`,
      adapterId,
      extensionVersion: '0.7.0',
      hasDownloadPermission: () => Promise.resolve(true),
      findInstalled: () => Promise.resolve(undefined),
      allowHttp: true,
    });
    expect(status).toEqual({
      ok: true,
      extensionVersion: '0.7.0',
      downloadPermission: true,
      installed: null,
    });

    const wrongPort = await queryMarketplaceAdapterStatus({
      isAllowedSource: (candidate) => candidate === market,
      senderOrigin: market,
      senderUrl: `${market.replace(':4173', ':4174')}/adapters/offered-adapter/`,
      adapterId,
      extensionVersion: '0.7.0',
      hasDownloadPermission: () => Promise.resolve(true),
      findInstalled: () => Promise.resolve(undefined),
      allowHttp: true,
    });
    expect(wrongPort).toEqual({ ok: false, code: 'ADAPTER_OFFER_REJECTED' });
  });
});

describe('closing marketplace review', () => {
  it('invalidates approval identity, preserves the original deadline and drops stale closes', async () => {
    const { offers, fetchMock, clock } = pipeline();
    const first = await offers.accept({ offer: request(), origin });
    const review = offers.review_(first.offerId, null);
    const deadline = offers.current()?.deadline;
    expect(offers.closeReview(first.offerId)).toBe(true);
    expect(offers.occupied()).toBe(false);
    clock.value += 100;
    const next = await offers.accept({ offer: request(), origin });
    expect(next.offerId).not.toBe(first.offerId);
    expect(offers.current()?.deadline).toBe(deadline);
    expect(offers.closeReview(first.offerId)).toBe(false);
    expect(() => offers.takeReview(review.reviewId)).toThrow();
    expect(offers.current()?.offerId).toBe(next.offerId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    offers.closeReview(next.offerId);
    clock.value += OFFER_MIN_INTERVAL_MS;
    await offers.accept({ offer: request(), origin });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('never reuses a closed package after the download grant is revoked', async () => {
    const opts = { permission: true };
    const { offers, fetchMock } = pipeline(opts);
    const first = await offers.accept({ offer: request(), origin });
    offers.closeReview(first.offerId);
    opts.permission = false;
    await expect(
      offers.accept({ offer: request(), origin }),
    ).rejects.toMatchObject({ code: 'HOST_PERMISSION_REQUIRED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(offers.occupied()).toBe(false);
  });
});

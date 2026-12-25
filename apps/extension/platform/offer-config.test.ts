import { describe, expect, it } from 'vitest';
import {
  marketplaceCsp,
  offerContentScriptMatches,
  offerMatches,
  offerOriginFromManifest,
  offerPermissionPattern,
  parseOfferOrigin,
  resolveMarketplaceOrigin,
  restoreMarketSites,
} from './offer-config.js';

describe('marketplace origin configuration', () => {
  it('restores multiple markets without activating legacy history or removed sites', () => {
    const first = 'https://market.example';
    const second = 'http://second.example:4173';
    const sites = [
      { origin: first, enabled: true },
      { origin: second, enabled: true },
    ];
    expect(restoreMarketSites(undefined, undefined, first)).toEqual([sites[0]]);
    expect(restoreMarketSites(undefined, [first, second], first)).toEqual([
      sites[0],
      { origin: second, enabled: false },
    ]);
    expect(restoreMarketSites(sites, [first], first)).toEqual(sites);
    for (const invalid of [
      [],
      [sites[0], sites[0]],
      [{ origin: second + '/path', enabled: true }],
      [{ origin: first, enabled: 'true' }],
    ]) {
      expect(restoreMarketSites(invalid, [first], first)).toEqual([]);
    }
  });
  it('treats an absent or blank value as an unconfigured source', () => {
    expect(parseOfferOrigin(undefined)).toBeUndefined();
    expect(parseOfferOrigin('')).toBeUndefined();
    expect(parseOfferOrigin('   ')).toBeUndefined();
  });
  it('allows HTTP in Settings while rejecting malformed origins', () => {
    for (const origin of ['http://market.example', 'http://192.168.1.5:4173']) {
      expect(parseOfferOrigin(origin, { allowHttp: true })).toBe(origin);
    }
    for (const origin of [
      'http://*.example',
      'http://market.example:0',
      'http://user@market.example',
      'http://market.example/path',
      'ftp://market.example',
    ]) {
      expect(() => parseOfferOrigin(origin, { allowHttp: true })).toThrow();
    }
  });
  it('accepts exactly one canonical HTTPS origin', () => {
    expect(parseOfferOrigin('https://market.example')).toBe(
      'https://market.example',
    );
    expect(parseOfferOrigin('  https://adapter-market.example.org  ')).toBe(
      'https://adapter-market.example.org',
    );
  });
  it.each([
    'https://market.example/',
    'https://market.example/path',
    'https://market.example/*',
    'https://market.example?x=1',
    'https://market.example#x',
    'https://user:pass@market.example',
    'https://market.example:8443',
    'https://market.example:443',
    'http://market.example',
    'ftp://market.example',
    'wss://market.example',
    'https://*.example',
    'https://*/*',
    'https://localhost',
    'https://127.0.0.1',
    'https://10.0.0.1',
    'https://intranet',
    'https://market.local',
    'https://Market.example',
    'https://market..example',
    'https://-market.example',
    'https://market_example.com',
    'not a url',
    'https://market.example,https://other.example',
  ])('fails the build for %s instead of correcting it', (value) => {
    expect(() => parseOfferOrigin(value)).toThrow();
  });
  it('recovers and re-validates the origin from a runtime manifest', () => {
    expect(offerOriginFromManifest(['https://market.example/*'])).toBe(
      'https://market.example',
    );
    // An unconfigured fixture has no entry, and a malformed or widened pattern recovers
    // nothing rather than granting a host.
    expect(offerOriginFromManifest(undefined)).toBeUndefined();
    expect(offerOriginFromManifest([])).toBeUndefined();
    for (const matches of [
      ['https://market.example'],
      ['https://market.example/packages/*'],
      ['https://*/*'],
      ['<all_urls>'],
      ['http://market.example/*'],
      ['https://127.0.0.1/*'],
      ['not a pattern/*'],
    ])
      expect(offerOriginFromManifest(matches), String(matches)).toBeUndefined();
    // A build emits exactly one entry; if a manifest ever carried several, only the
    // first is recovered and the rest still grant nothing on their own.
    expect(
      offerOriginFromManifest([
        'https://market.example/*',
        'https://other.example/*',
      ]),
    ).toBe('https://market.example');
  });
  it('derives the match, permission and CSP values from one origin', () => {
    const origin = 'https://market.example';
    expect(offerMatches(origin)).toEqual([`${origin}/*`]);
    expect(offerPermissionPattern(origin)).toEqual(`${origin}/*`);
    const csp = marketplaceCsp(origin);
    expect(csp).toContain(origin);
    expect(csp).toContain('ws://127.0.0.1:*');
    expect(csp).toContain('http://127.0.0.1:*');
    expect(csp).toContain("script-src 'self'");
    // Custom hosts are restricted to catalog and package paths.
    expect(csp).not.toMatch(/https:(\s|$)/);
    expect(csp).not.toContain('*://');
    expect(csp.split('connect-src ')[1]).toBe(
      `ws://127.0.0.1:* http://127.0.0.1:* ${origin} https://*/packages/ https://*/catalog/v1/index.json http://*:*/packages/ http://*:*/catalog/v1/index.json`,
    );
    // An unconfigured fixture keeps the loopback-only policy exactly as it was.
    expect(marketplaceCsp(undefined)).toBe(
      "script-src 'self'; object-src 'self'; connect-src ws://127.0.0.1:* http://127.0.0.1:*",
    );
  });

  it('accepts a canonical loopback HTTP origin only when allowLoopback is explicitly enabled', () => {
    for (const loopback of [
      'http://127.0.0.1:4173',
      'http://localhost:4173',
      'http://127.0.0.1',
      'http://localhost',
    ]) {
      expect(() => parseOfferOrigin(loopback)).toThrow();
      expect(parseOfferOrigin(loopback, { allowLoopback: true })).toBe(
        loopback,
      );
      expect(offerOriginFromManifest([`${loopback}/*`])).toBeUndefined();
      expect(
        offerOriginFromManifest([`${loopback}/*`], { allowLoopback: true }),
      ).toBe(loopback);
    }
    expect(offerPermissionPattern('http://127.0.0.1:4173')).toBe(
      'http://127.0.0.1/*',
    );
    expect(offerPermissionPattern('http://localhost:4173')).toBe(
      'http://localhost/*',
    );
    expect(offerContentScriptMatches('https://market.example')).toEqual([
      'https://market.example/adapters/*',
    ]);
    expect(offerContentScriptMatches('http://127.0.0.1:4173')).toEqual([
      'http://127.0.0.1/adapters/*',
    ]);
    expect(offerContentScriptMatches('http://localhost:4173')).toEqual([
      'http://localhost/adapters/*',
    ]);
    expect(
      resolveMarketplaceOrigin({
        configuredOrigin: 'https://market.example',
        manifestMatches: ['https://market.example/adapters/*'],
      }),
    ).toBe('https://market.example');
    expect(
      resolveMarketplaceOrigin({
        configuredOrigin: 'https://market.example',
        manifestMatches: ['https://other.example/adapters/*'],
      }),
    ).toBeUndefined();
    expect(
      resolveMarketplaceOrigin({
        configuredOrigin: 'http://127.0.0.1:4173',
        manifestMatches: ['http://127.0.0.1/adapters/*'],
        allowLoopback: false,
      }),
    ).toBeUndefined();
    expect(
      resolveMarketplaceOrigin({
        configuredOrigin: 'http://127.0.0.1:4173',
        manifestMatches: ['http://127.0.0.1/adapters/*'],
        allowLoopback: true,
      }),
    ).toBe('http://127.0.0.1:4173');
    // Even with allowLoopback, non-loopback HTTP, LAN IPs, HTTPS loopback, redundant
    // default ports, paths, credentials and wildcards must still fail the build.
    for (const bad of [
      'http://market.example',
      'http://192.168.1.10:4173',
      'http://0.0.0.0:4173',
      'http://127.0.0.2:4173',
      'http://market.local:4173',
      'https://127.0.0.1:4173',
      'https://localhost:4173',
      'http://127.0.0.1:80',
      'http://127.0.0.1:0',
      'http://127.0.0.1:4173/',
      'http://user:pass@127.0.0.1:4173',
      'http://LOCALHOST:4173',
    ])
      expect(
        () => parseOfferOrigin(bad, { allowLoopback: true }),
        bad,
      ).toThrow();
  });
});

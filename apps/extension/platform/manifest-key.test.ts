import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXTENSION_ID,
  DEFAULT_MANIFEST_KEY,
  DEV_MARKET_EXTENSION_ID,
  DEV_MARKET_MANIFEST_KEY,
  extensionIdFromManifestKey,
  parseManifestKey,
} from './manifest-key.js';

describe('manifest key configuration', () => {
  it('derives distinct deterministic Chrome extension IDs for default and dev-market builds', async () => {
    const defaultId = await extensionIdFromManifestKey(DEFAULT_MANIFEST_KEY);
    const devMarketId = await extensionIdFromManifestKey(
      DEV_MARKET_MANIFEST_KEY,
    );
    expect(defaultId).toBe(DEFAULT_EXTENSION_ID);
    expect(devMarketId).toBe(DEV_MARKET_EXTENSION_ID);
    expect(defaultId).not.toBe(devMarketId);
    expect(defaultId).toMatch(/^[a-p]{32}$/);
    expect(devMarketId).toMatch(/^[a-p]{32}$/);
  });

  it('selects built-in keys, supports none for CWS submission, and rejects invalid keys', () => {
    expect(parseManifestKey(undefined)).toBe(DEFAULT_MANIFEST_KEY);
    expect(parseManifestKey('')).toBe(DEFAULT_MANIFEST_KEY);
    expect(parseManifestKey(undefined, { devMarket: true })).toBe(
      DEV_MARKET_MANIFEST_KEY,
    );
    expect(parseManifestKey('default', { devMarket: true })).toBe(
      DEFAULT_MANIFEST_KEY,
    );
    expect(parseManifestKey('dev-market')).toBe(DEV_MARKET_MANIFEST_KEY);
    expect(parseManifestKey('none')).toBeUndefined();
    expect(parseManifestKey(DEFAULT_MANIFEST_KEY)).toBe(DEFAULT_MANIFEST_KEY);

    expect(() => parseManifestKey('not-base64!')).toThrow();
    expect(() => parseManifestKey('AAAA')).toThrow();
    // Valid Base64 length, wrong ASN.1 tag (not SEQUENCE 0x30).
    const nonSequence = Buffer.alloc(294, 0x01).toString('base64');
    expect(() => parseManifestKey(nonSequence)).toThrow();
    expect(() =>
      parseManifestKey(
        Buffer.concat([Buffer.from([0x30]), Buffer.alloc(199)]).toString(
          'base64',
        ),
      ),
    ).toThrow();
    expect(() =>
      parseManifestKey(
        Buffer.concat([
          Buffer.from(DEFAULT_MANIFEST_KEY, 'base64'),
          Buffer.from([0]),
        ]).toString('base64'),
      ),
    ).toThrow();
  });
});

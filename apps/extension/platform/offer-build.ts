import { parseOfferOrigin } from './offer-config.js';
import { DEV_MARKET_MANIFEST_KEY, parseManifestKey } from './manifest-key.js';

// The build-time half of the extension configuration. This module is imported only by
// the WXT config, which runs in Node, so the environment is read here and nowhere else.
// The runtime must never read `process.env`: a service worker has no `process`, and
// referencing it there fails the entire background script. The worker instead recovers
// the origin from the manifest this value derived, so there is still one source of truth
// for what Chrome was actually built with.
const defaultOrigin = 'http://127.0.0.1:4173';
export const fixtureOutputDir = process.env['AGENT_TABSET_E2E_OUT_DIR'];

// Isolated test builds can explicitly omit the Marketplace or use a different
// identity for compatibility tests. The unpacked application keeps one ID.
const configuredOrigin = process.env['AGENT_TABSET_OFFER_ORIGINS'];
export const offerOrigin = parseOfferOrigin(
  fixtureOutputDir ? configuredOrigin : (configuredOrigin ?? defaultOrigin),
  { allowLoopback: true },
);
if (!fixtureOutputDir && !offerOrigin)
  throw new Error('The dev-market build requires one Marketplace origin.');
export const allowLoopbackOffer = offerOrigin?.startsWith('http:') ?? false;
export const manifestKey = fixtureOutputDir
  ? parseManifestKey(process.env['AGENT_TABSET_MANIFEST_KEY'], {
      devMarket: true,
    })
  : DEV_MARKET_MANIFEST_KEY;

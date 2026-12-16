import { defineContentScript } from 'wxt/utils/define-content-script';
import {
  MARKETPLACE_BRIDGE_CHANNEL,
  MarketplaceBridgeReadyEventSchema,
  MarketplaceBridgeRequestSchema,
  MarketplaceInternalBridgeRequestSchema,
  parse,
  safeParse,
} from '@agent-tabset/protocol';
import { configuredOfferOrigin } from '../platform/offer-runtime.js';

// Isolated-world bridge injected ONLY on `<configured-origin>/adapters/*` in builds
// that designate a WebMCP marketplace. Eliminates hardcoded extension IDs so any
// open-source fork, unpacked build, or compatible WebMCP client works out of the box.
//
// This script holds no privilege: it forwards only validated `adapter.status` and
// `adapter.offer` envelopes to the extension's background service worker, which
// independently validates Chrome's authoritative `sender.origin` and `sender.url`.
export default defineContentScript({
  // Overridden at build time by `wxt.config.ts` (`entrypoints:resolved`) and removed
  // completely in test fixtures without a Marketplace (`entrypoints:found`).
  matches: ['https://marketplace.invalid/adapters/*'],
  runAt: 'document_start',
  allFrames: false,
  main(ctx) {
    const expectedOrigin = configuredOfferOrigin();
    if (
      !expectedOrigin ||
      window.top !== window ||
      window.location.origin !== expectedOrigin
    )
      return;

    const providerId = crypto.randomUUID();
    const rawName = chrome.runtime.getManifest().name.trim();
    const clientName =
      rawName.length > 0 ? rawName.slice(0, 120) : 'AgentTabset';

    window.addEventListener(
      'message',
      (event: MessageEvent) => {
        if (ctx.isInvalid || !chrome.runtime?.id) return;
        if (event.source !== window || event.origin !== expectedOrigin) return;
        const parsed = safeParse(MarketplaceBridgeRequestSchema, event.data);
        if (!parsed.success) return;
        const request = parsed.output;
        if (
          request.providerId !== undefined &&
          request.providerId !== providerId
        )
          return;

        const internal = parse(MarketplaceInternalBridgeRequestSchema, {
          type: 'marketplace.bridge',
          payload: request.payload,
        });
        void chrome.runtime
          .sendMessage(internal)
          .then((response: unknown) => {
            if (ctx.isInvalid || !chrome.runtime?.id) return;
            window.postMessage(
              {
                channel: MARKETPLACE_BRIDGE_CHANNEL,
                direction: 'extension-to-page',
                requestId: request.requestId,
                providerId,
                clientName,
                payload: response,
              },
              expectedOrigin,
            );
          })
          .catch(() => {
            if (ctx.isInvalid || !chrome.runtime?.id) return;
            window.postMessage(
              {
                channel: MARKETPLACE_BRIDGE_CHANNEL,
                direction: 'extension-to-page',
                requestId: request.requestId,
                providerId,
                clientName,
                payload: { ok: false, code: 'INTERNAL_ERROR' },
              },
              expectedOrigin,
            );
          });
      },
      { signal: ctx.signal },
    );

    const ready = parse(MarketplaceBridgeReadyEventSchema, {
      channel: MARKETPLACE_BRIDGE_CHANNEL,
      direction: 'extension-to-page',
      event: 'ready',
      providerId,
      clientName,
    });
    window.postMessage(ready, expectedOrigin);
  },
});

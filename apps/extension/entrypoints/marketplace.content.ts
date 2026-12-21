import { defineContentScript } from 'wxt/utils/define-content-script';
import {
  MARKETPLACE_BRIDGE_CHANNEL,
  MarketplaceBridgeReadyEventSchema,
  MarketplaceBridgeRequestSchema,
  MarketplaceInternalBridgeRequestSchema,
  parse,
  safeParse,
} from '@agent-tabset/protocol';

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
  async main(ctx) {
    const expectedOrigin = window.location.origin;
    if (
      window.top !== window ||
      (await chrome.runtime
        .sendMessage('marketplace.active')
        .catch(() => false)) !== true
    )
      return;
    // Only the extension frame receives the one-use token. Keep both it and the
    // MessagePort out of the marketplace's public bridge and the frame URL.
    let dismiss: (() => void) | undefined;
    function showReview(token: string) {
      dismiss?.();
      const host = document.createElement('div');
      const shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `
        dialog { all: initial; position: fixed; inset: 0; display: none; width: min(540px, 94vw); height: min(590px, 92vh);
          max-width: none; max-height: none; margin: auto; padding: 0; border: 0;
          border-radius: 16px; overflow: hidden; box-shadow: 0 14px 60px #0003; }
        dialog[open], dialog:popover-open { display: block; }
        dialog::backdrop { background: rgb(0 0 0 / 35%); }
        dialog[popover] { inset: 24px 0 auto; width: min(400px, 94vw); height: 48px; }
        iframe { display: block; border: none; width: 100%; height: 100%; }
      `;
      const dialog = document.createElement('dialog');
      const frame = document.createElement('iframe');
      frame.title = 'AgentTabset';
      frame.src = chrome.runtime.getURL('/market-review.html');
      const channel = new MessageChannel();
      const timeout = window.setTimeout(() => remove(), 8000);
      const remove = () => {
        window.clearTimeout(timeout);
        channel.port1.close();
        dialog.close();
        host.remove();
        if (dismiss === remove) dismiss = undefined;
        // In-page review does not necessarily cause a window focus event.
        if (!ctx.isInvalid) window.postMessage(ready, expectedOrigin);
      };
      dismiss = remove;
      channel.port1.onmessage = ({ data }) => {
        if (data === 'ready') window.clearTimeout(timeout);
        if (data === 'close') remove();
        if (data === 'warning') dialog.style.height = 'min(260px, 92vh)';
        if (data === 'success') {
          dialog.close();
          dialog.popover = 'manual';
          dialog.showPopover();
          window.setTimeout(remove, 1800);
        }
      };
      frame.addEventListener(
        'load',
        () => {
          frame.contentWindow?.postMessage(token, new URL(frame.src).origin, [
            channel.port2,
          ]);
        },
        { once: true },
      );
      dialog.oncancel = (event) => {
        event.preventDefault();
        channel.port1.postMessage('cancel');
      };
      dialog.append(frame);
      shadow.append(style, dialog);
      document.documentElement.append(host);
      dialog.showModal();
      frame.focus();
    }
    ctx.onInvalidated(() => dismiss?.());
    // HTTP markets lack randomUUID. The bridge needs an opaque per-page ID.
    const providerId = Array.from(
      crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('');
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
            if (
              response &&
              typeof response === 'object' &&
              'token' in response &&
              typeof response.token === 'string' &&
              'payload' in response
            ) {
              showReview(response.token);
              response = response.payload;
            }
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

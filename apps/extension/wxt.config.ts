import { defineConfig } from 'wxt';
import {
  marketplaceCsp,
  offerContentScriptMatches,
} from './platform/offer-config';
import {
  allowLoopbackOffer,
  fixtureOutputDir,
  manifestKey,
  offerOrigin,
} from './platform/offer-build';

// A marketplace page may probe status or hand off an adapter offer only if its origin
// is this build's designated origin. The dev-market build defaults to the local
// Marketplace. Only isolated test fixtures can omit the content script.
//
// Using an isolated-world content script scoped exclusively to `<origin>/adapters/*`
// removes hardcoded extension IDs so any open-source fork, unpacked build, or compatible
// WebMCP client works with the marketplace out of the box.
export default defineConfig({
  imports: false,
  manifestVersion: 3,
  outDirTemplate: '{{browser}}-mv{{manifestVersion}}-dev-market',
  ...(fixtureOutputDir ? { outDir: fixtureOutputDir } : {}),
  vite: () => ({
    define: {
      __AGENT_TABSET_OFFER_ORIGIN__: JSON.stringify(offerOrigin ?? ''),
      __AGENT_TABSET_LOOPBACK_OFFER__: JSON.stringify(allowLoopbackOffer),
    },
  }),
  hooks: {
    'entrypoints:found': (_wxt, infos) => {
      if (offerOrigin) return;
      for (let index = infos.length - 1; index >= 0; index -= 1) {
        if (infos[index]?.name === 'marketplace') infos.splice(index, 1);
      }
    },
    'entrypoints:resolved': (_wxt, entrypoints) => {
      if (!offerOrigin) return;
      for (const entry of entrypoints) {
        if (entry.type === 'content-script' && entry.name === 'marketplace') {
          entry.options.matches = offerContentScriptMatches(offerOrigin);
          entry.options.runAt = 'document_start';
          entry.options.allFrames = false;
        }
      }
    },
  },
  manifest: {
    ...(manifestKey ? { key: manifestKey } : {}),
    name: 'AgentTabset',
    minimum_chrome_version: '140.0.7339.207',
    description: offerOrigin
      ? `Browser workspaces for external AI agents (Dev Market: ${offerOrigin}).`
      : 'Browser workspaces for external AI agents.',
    permissions: [
      'sidePanel',
      'storage',
      'tabs',
      'tabGroups',
      'scripting',
      'activeTab',
      'alarms',
      'userScripts',
    ],
    optional_permissions: ['contentSettings'],
    // http://*/* and https://*/* cover ordinary sites; the loopback rendezvous needs
    // its own entry because fetch() to HTTP requires a host permission, unlike the
    // WebSocket bridge which the CSP alone permits.
    optional_host_permissions: [
      'http://*/*',
      'https://*/*',
      'http://127.0.0.1/*',
    ],
    web_accessible_resources: offerOrigin
      ? [
          {
            resources: ['market-review.html'],
            matches: [
              'https://*/*',
              ...(allowLoopbackOffer
                ? ['http://127.0.0.1/*', 'http://localhost/*']
                : []),
            ],
          },
        ]
      : [],
    action: { default_title: 'AgentTabset' },
    content_security_policy: {
      // connect-src must permit the loopback bridge and the pairing rendezvous.
      // Narrowing this to ws-only would break pairing by discovery; the exposure is
      // limited to loopback, the default market and custom catalog/package paths.
      extension_pages: marketplaceCsp(offerOrigin),
    },
  },
});

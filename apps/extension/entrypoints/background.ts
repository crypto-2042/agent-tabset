import type { Browser } from 'wxt/browser';
import { PanelNotifications } from '../platform/panel-notifications.js';
import { isExactPanelSender, isPanelSender } from '../platform/panel-pages.js';
import { VersionedRead } from '../runtime/panel-reads.js';
import { ReadPages } from '../runtime/pages.js';
import {
  GatewayDiagnosticRequestSchema,
  GatewayDiagnosticsSchema,
  ReviewReadSchema,
  ReviewResponseSchema,
  HistoryRequestSchema,
  HistoryResponseSchema,
  MAX_MARKETS,
  MAX_ACTIVITY_PAGE_ITEMS,
  MAX_RPC_BYTES,
  OFFER_MIN_INTERVAL_MS,
  MarketplaceInternalBridgeRequestSchema,
  PanelReadRequestSchema,
  PanelReadResponseSchema,
  PanelLiveSnapshotSchema,
  siteGrantFromPattern,
  adapterPermissionPatterns,
  ALL_SITE_ORIGINS,
  siteGrantPattern,
  sitePermissionPattern,
  PanelRequestSchema,
  PanelResponseSchema,
  parse,
  parseMarketplaceDetailUrl,
  safeError,
  RuntimeFailure,
  SessionStoreSchema,
  safeParse,
} from '@agent-tabset/protocol';
import type { AdapterView } from '@agent-tabset/protocol';
import { RuntimeAttentionController } from '../runtime/attention.js';
import { GatewayRepository } from '../runtime/gateways.js';
import { PairingDiscovery } from '../runtime/pairing.js';
import { ChromeGatewayStorage } from '../platform/gateway-storage.js';
import { BridgeManager } from '../runtime/bridges.js';
import { AdapterRepository } from '../runtime/adapters.js';
import {
  OfferPipeline,
  offerFailureCode,
  queryMarketplaceAdapterStatus,
} from '../runtime/offers.js';
import {
  parseOfferOrigin,
  restoreMarketSites,
  type MarketSite,
  offerContentScriptMatches,
  offerPermissionPattern,
  resolveMarketplaceOrigin,
} from '../platform/offer-config.js';
import {
  configuredOfferOrigin,
  isLoopbackOfferBuild,
} from '../platform/offer-runtime.js';
import { MarketplaceDownloadStore } from '../platform/marketplace-download.js';
import { ChromeAdapterStorage } from '../platform/adapter-storage.js';
import {
  AdapterWebMcpProvider,
  userScriptsAvailable,
} from '../platform/adapter-provider.js';
import { IndexedDbActivity } from '../runtime/activity.js';
import { NativeWebMcpProvider, scanPage } from '../platform/native-webmcp.js';
import { defineBackground } from 'wxt/utils/define-background';
import { ExtensionBridge } from '../runtime/bridge.js';
import { ChromeRuntimeRepository } from '../runtime/repository.js';
import { TaskRuntime } from '../runtime/tasks.js';
import {
  ChromeWorkspace,
  readTabActivation,
  readSplitWindows,
  readAiWindow,
} from '../platform/browser.js';
import { DebugModeStore } from '../platform/debug-mode.js';
import { SITE_POPUP_PERMISSION, SitePopups } from '../platform/site-popups.js';

const encoder = new TextEncoder();
const TOOL_BADGE_COLOR = '#0071e3';

export default defineBackground(() => {
  const notifications = new PanelNotifications();
  const activityPages = new ReadPages();
  chrome.runtime.onConnect.addListener((port) => {
    const session = embeddedReview;
    const sender = port.sender;
    if (
      port.name === session?.token &&
      !session.documentId &&
      sender?.documentId &&
      sender.frameId !== 0 &&
      sender.tab?.id === session.tabId &&
      isExactPanelSender(sender, '/market-review.html')
    ) {
      session.documentId = sender.documentId;
      port.onDisconnect.addListener(() => {
        if (embeddedReview !== session) return;
        embeddedReview = undefined;
        if (reviewTab?.tabId === session.tabId) closeReview(reviewTab.offerId);
      });
      port.postMessage(true);
      return;
    }
    notifications.connect(port);
    // Opening the panel or settings is the natural retry point. Triggering it on
    // port connect (never on panel.read) avoids reconnect storms while offline.
    if (
      port.name === 'panel-updates' &&
      isPanelSender(port.sender) &&
      bridge.status !== 'connected'
    )
      void ready.then(() => bridge.reconnect()).catch(() => {});
  });
  const repository = new ChromeRuntimeRepository();
  const activity = new IndexedDbActivity(() => {
    notifications.dirty('activity');
  });
  const browser = new ChromeWorkspace();
  const sitePopups = new SitePopups();
  const adapters = new AdapterRepository(new ChromeAdapterStorage(), activity);
  const marketplaceDownload = new MarketplaceDownloadStore();
  // The marketplace origin is a build-time value cross-checked against the runtime
  // manifest's `content_scripts` matches so Chrome's injected bridge and this worker
  // cannot drift apart, without touching `process` in the service worker.
  const loopbackAllowed = isLoopbackOfferBuild();
  const designatedOrigin = resolveMarketplaceOrigin({
    configuredOrigin: configuredOfferOrigin(),
    manifestMatches: chrome.runtime.getManifest().content_scripts?.[0]?.matches,
    allowLoopback: loopbackAllowed,
  });
  let markets: MarketSite[] = [];
  const customId = 'selected-market';
  async function registerMarkets(origins: readonly string[]) {
    const js = chrome.runtime.getManifest().content_scripts?.[0]?.js;
    if (!designatedOrigin || !js?.length)
      throw new RuntimeFailure('INVALID_ARGUMENT');
    const installed = await chrome.scripting.getRegisteredContentScripts({
      ids: [customId],
    });
    const matches = new Set(origins.flatMap(offerContentScriptMatches));
    for (const pattern of offerContentScriptMatches(designatedOrigin))
      matches.delete(pattern);
    if (!matches.size) {
      if (installed.length)
        await chrome.scripting.unregisterContentScripts({ ids: [customId] });
      return;
    }
    const script = {
      id: customId,
      matches: [...matches],
      js,
      runAt: 'document_start' as const,
      persistAcrossSessions: true,
    };
    if (installed.length) await chrome.scripting.updateContentScripts([script]);
    else await chrome.scripting.registerContentScripts([script]);
  }
  async function changeMarket(origin: string, add: boolean) {
    if (
      !designatedOrigin ||
      parseOfferOrigin(origin, { allowHttp: true }) !== origin
    )
      throw new RuntimeFailure('INVALID_ARGUMENT');
    const next = markets.filter((site) => site.origin !== origin);
    if (add) {
      if (next.length >= MAX_MARKETS)
        throw new RuntimeFailure('INVALID_ARGUMENT');
      if (
        !(await chrome.permissions.contains({
          origins: [offerPermissionPattern(origin)],
        }))
      )
        throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
      next.unshift({ origin, enabled: true });
    }
    const sources = next
      .filter((site) => site.enabled)
      .map((site) => site.origin);
    await registerMarkets(sources);
    await chrome.storage.local.set({
      'market-sites': next,
      ...(add ? { 'marketplace-download-enabled': true } : {}),
    });
    markets = next;
    offers.allowSources(sources);
    const pending = offers.current();
    if (pending && !offers.allowedSource(pending.provenance.origin)) {
      offers.dismiss(pending.offerId);
      pendingReview = undefined;
      reviewTab = undefined;
    }
    if (embeddedReview && !offers.allowedSource(embeddedReview.origin))
      embeddedReview = undefined;
    liveReader.invalidate();
    notifications.dirty('live');
  }
  const hasMarketplaceDownloadPermission = async (
    origin: string,
  ): Promise<boolean> => {
    if (!offers.allowedSource(origin) || !(await marketplaceDownload.get()))
      return false;
    const granted = await chrome.permissions
      .contains({ origins: [offerPermissionPattern(origin)] })
      .catch(() => false);
    return granted && offers.allowedSource(origin);
  };
  const offers: OfferPipeline = new OfferPipeline({
    isAllowedSource: (origin: string) => offers.allowedSource(origin),
    hasDownloadPermission: hasMarketplaceDownloadPermission,
    fetch: (url: string, init: RequestInit) => fetch(url, init),
    now: () => performance.now(),
    allowHttp: true,
  });
  const adapterReader = new VersionedRead(() => adapters.views());
  let adapterRevision = 0;
  let adapterCacheRevision = -1;
  let adapterCache: AdapterView[] = [];
  // A package handed off by a marketplace page is staged inside the worker by
  // OfferPipeline: this listener validates the sender and the response contract only.
  let pendingReview: ReturnType<OfferPipeline['currentReview']>;
  const offerProjection = () => {
    const pending = offers.current();
    if (!pending) return undefined;
    return {
      offerId: pending.offerId,
      manifest: pending.pack.manifest,
      sourceDigest: pending.sourceDigest,
      packageDigest: pending.packageDigest,
      source: pending.pack.source,
      expiresAt: pending.expiresAt,
      provenance: pending.provenance,
    };
  };
  const adapterViews = async (fresh = false) => {
    if (!fresh && adapterCacheRevision === adapterRevision) return adapterCache;
    const revision = adapterRevision;
    const views = await adapterReader.read();
    if (revision === adapterRevision) {
      const changed =
        adapterCacheRevision >= 0 &&
        JSON.stringify(
          adapterCache.map((item) => [
            item.manifest.id,
            item.enabled,
            item.integrity,
          ]),
        ) !==
          JSON.stringify(
            views.map((item) => [
              item.manifest.id,
              item.enabled,
              item.integrity,
            ]),
          );
      adapterCache = views;
      if (changed)
        queueMicrotask(() => {
          notifications.dirty('adapters');
          refreshRuntimeAttention();
        });
      adapterCacheRevision = revision;
    }
    return views;
  };
  // A preview never registers tools or dispatches an adapter. Chrome enforces
  // host access (including temporary activeTab access) at injection time.
  const badgeRequests = new Map<number, symbol>();
  async function updateBadge(tab: Browser.tabs.Tab) {
    const tabId = tab.id;
    if (tabId === undefined) return;
    const request = Symbol();
    badgeRequests.set(tabId, request);
    try {
      let count = 0;
      if (
        tab.active &&
        tab.status === 'complete' &&
        tab.url &&
        /^https?:/.test(tab.url)
      ) {
        const origin = new URL(tab.url).origin;
        const [preview, session] = await Promise.all([
          scanPage(tabId),
          repository.loadSession(),
        ]);
        if (preview.ok && preview.origin === origin)
          count = preview.tools.length;
        const member = session.tabs.find(
          (item) => item.tabId === tabId && item.membership === 'attached',
        );
        if (member)
          count += session.tools.filter(
            (tool) =>
              tool.source === 'adapter' &&
              tool.taskId === member.taskId &&
              tool.tabId === tabId &&
              tool.origin === origin,
          ).length;
      }
      if (badgeRequests.get(tabId) !== request) return;
      const text = count > 99 ? '99+' : count ? String(count) : '';
      await chrome.action.setBadgeText({ tabId, text });
    } catch {
      // A tab can close while Chrome resolves the preview.
      if (badgeRequests.get(tabId) === request)
        await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    } finally {
      if (badgeRequests.get(tabId) === request) badgeRequests.delete(tabId);
    }
  }
  async function refreshToolbarBadge() {
    const tabs = await chrome.tabs.query({ active: true });
    await Promise.all(tabs.map(updateBadge));
  }
  void chrome.action.setBadgeBackgroundColor({ color: TOOL_BADGE_COLOR });
  const debugMode = new DebugModeStore();
  const runtime = new TaskRuntime(
    repository,
    browser,
    new AdapterWebMcpProvider(
      new NativeWebMcpProvider(),
      adapters,
      repository,
      browser,
    ),
    activity,
    () => {
      liveReader.invalidate();
      notifications.dirty('live');
    },
    adapters,
  );
  const gateways = new GatewayRepository(
    new ChromeGatewayStorage(),
    chrome.runtime.id,
  );
  const bridge = new BridgeManager(
    gateways,
    (profile) =>
      new ExtensionBridge(
        profile,
        {
          handle: async (request, client, signal) => {
            await ready;
            const response = await runtime.handle(request, client, signal);
            if (
              response.status === 'error' &&
              response.error.code === 'ADAPTER_INTEGRITY_FAILED'
            )
              refreshRuntimeAttention(true);
            if (
              response.status === 'error' &&
              response.error.code === 'USER_SCRIPTS_UNAVAILABLE'
            )
              refreshRuntimeAttention();
            // A rejected call is what reveals a missing site grant, so the owned
            // tab row must offer its inline review without waiting for a poll.
            if (
              response.status === 'error' &&
              response.error.code === 'HOST_PERMISSION_REQUIRED'
            )
              refreshRuntimeAttention();
            return response;
          },
        },
        activity,
        (owner, switched) =>
          runtime
            .disconnectOwner(owner, switched)
            .finally(() => refreshRuntimeAttention()),
        () => checkConnections(),
        () => {
          liveReader.invalidate();
          notifications.dirty('live');
        },
      ),
  );
  const runtimeAttention = new RuntimeAttentionController(
    async () => {
      const [tasks, session, live, views, scriptsAvailable] = await Promise.all(
        [
          repository.loadTasks(),
          repository.loadSession(),
          browser.list(),
          adapterViews(),
          userScriptsAvailable(),
        ],
      );
      return {
        tasks,
        session,
        live,
        adapters: views,
        userScriptsAvailable: scriptsAvailable,
        hasPermission: (url) => browser.hasPermission(url),
      };
    },
    () => {
      liveReader.invalidate();
      notifications.dirty('live');
    },
  );
  let connectionFingerprint = '';
  const checkConnections = () => {
    const next = JSON.stringify(bridge.connections());
    if (next !== connectionFingerprint) {
      connectionFingerprint = next;
      liveReader.invalidate();
      notifications.dirty('live');
      refreshRuntimeAttention();
    }
  };
  const ready = (async () => {
    await chrome.storage.local.setAccessLevel({
      accessLevel: 'TRUSTED_CONTEXTS',
    });
    await chrome.storage.session.setAccessLevel({
      accessLevel: 'TRUSTED_CONTEXTS',
    });
    if (designatedOrigin) {
      const stored = await chrome.storage.local.get([
        'market-sites',
        'market-origins',
      ]);
      markets = restoreMarketSites(
        stored['market-sites'],
        stored['market-origins'],
        designatedOrigin,
      );
      offers.allowSources(
        markets.filter((site) => site.enabled).map((site) => site.origin),
      );
      await registerMarkets(offers.allowedOrigins()).catch(() => {});
    }
    await sitePopups.reconcile().catch(() => {});
    await adapters.restore();
    await runtime.initialize();
    await runtime.retireLegacyConnections();
    await bridge.initialize();
  })();
  // The injected script asks this worker for the active origin and waits for ready.
  // Never make worker readiness depend on that script finishing.
  void ready.then(bootstrapMarketplaceBridgeTabs).catch(() => {});
  void ready.catch(() => {
    bridge.status = 'error';
  });
  const refreshRuntimeAttention = (adaptersChanged = false) => {
    liveReader.invalidate();
    notifications.dirty('live');
    if (adaptersChanged) {
      adapterRevision++;
      adapterReader.invalidate();
      notifications.dirty('adapters');
    }
    void ready
      .then(
        () => runtimeAttention.refresh(),
        () => runtimeAttention.refresh(),
      )
      .catch(() => {});
  };
  // One origin grant for every HTTP(S) site, requested from a user click in Settings.
  // This removes per-site permission prompts from the agent's path.
  const readWideSiteOrigins = async () => {
    const checks = await Promise.all(
      ALL_SITE_ORIGINS.map((pattern) =>
        chrome.permissions.contains({ origins: [pattern] }).catch(() => false),
      ),
    );
    return ALL_SITE_ORIGINS.filter((_, index) => checks[index]);
  };
  const currentReviewProjection = (adapterList: AdapterView[]) => {
    if (!offers.current()) pendingReview = undefined;
    const boundReview = offers.currentReview();
    return boundReview && boundReview.reviewId === pendingReview?.reviewId
      ? {
          reviewId: boundReview.reviewId,
          offerId: boundReview.offerId,
          manifest: boundReview.pack.manifest,
          sourceDigest: boundReview.sourceDigest,
          packageDigest: boundReview.packageDigest,
          source: boundReview.pack.source,
          expiresAt: boundReview.expiresAt,
          provenance: boundReview.provenance,
          before:
            boundReview.before === null
              ? null
              : (adapterList.find(
                  (item) =>
                    item.manifest.id === boundReview.pack.manifest.id &&
                    item.revision === boundReview.before?.revision,
                ) ?? null),
        }
      : undefined;
  };
  const liveReader = new VersionedRead(async () => {
    const previousAdapterStatus = JSON.stringify(
      adapterCache.map((item) => [
        item.manifest.id,
        item.enabled,
        item.integrity,
      ]),
    );
    const [
      views,
      scriptsAvailable,
      live,
      session,
      debugEnabled,
      splitWindows,
      aiWindow,
      tabActivation,
      wideSiteOrigins,
      granted,
      tasks,
    ] = await Promise.all([
      adapterViews(),
      userScriptsAvailable(),
      browser.list(),
      repository.loadSession(),
      debugMode.get(),
      readSplitWindows(),
      readAiWindow(),
      readTabActivation(),
      readWideSiteOrigins(),
      browser.grantedOrigins(),
      repository.loadTasks(),
    ]);
    if (
      previousAdapterStatus !==
        JSON.stringify(
          views.map((item) => [item.manifest.id, item.enabled, item.integrity]),
        ) ||
      (views.some((item) => item.enabled) &&
        runtimeAttention
          .snapshot()
          .issues.some((issue) => issue.kind === 'user_scripts_unavailable') ===
          scriptsAvailable)
    )
      await runtimeAttention.refresh();
    const sessionTabIds = new Set(session.tabs.map((member) => member.tabId));
    const stagedOffer = offerProjection();
    const reviewProjection = currentReviewProjection(views);
    return parse(PanelLiveSnapshotSchema, {
      runtimeAttention: await runtimeAttention.readCurrent(),
      connections: bridge.connections(),
      userScriptsAvailable: scriptsAvailable,
      debugMode: debugEnabled,
      splitWindows,
      aiWindow,
      tabActivation,
      allSitesAccess: wideSiteOrigins.length === ALL_SITE_ORIGINS.length,
      wideSiteOrigins,
      tabDetails: live
        .filter((tab) => sessionTabIds.has(tab.tabId))
        .map((tab) => {
          const detail = { ...tab };
          delete detail.navigationPending;
          delete detail.openerTabId;
          delete detail.pinned;
          return detail;
        }),
      paired: bridge.status !== 'unpaired',
      connection: bridge.status,
      // Only patterns that map to a manageable grant are listed; a path- or
      // port-scoped pattern is not something the user granted from Settings.
      siteGrants: granted
        .map((pattern) => siteGrantFromPattern(pattern))
        .filter((grant) => grant !== undefined),
      ...(stagedOffer ? { pendingAdapterOffer: stagedOffer } : {}),
      ...(reviewProjection ? { adapterOfferReview: reviewProjection } : {}),
      ...(designatedOrigin
        ? {
            marketplaces: await Promise.all(
              markets.map(async ({ origin }) => ({
                origin,
                downloadEnabled: await hasMarketplaceDownloadPermission(origin),
              })),
            ),
          }
        : {}),
      tasks,
      browserProgress: runtime.browserProgress(),
      tabs: session.tabs,
      tools: session.tools,
    });
  });
  const readActivity = async (cursor?: string) => {
    const events = (await activity.list()).slice().reverse();
    return {
      ...(await activityPages.read(
        `panel:activity:${MAX_ACTIVITY_PAGE_ITEMS}`,
        events,
        MAX_ACTIVITY_PAGE_ITEMS,
        cursor,
      )),
      total: events.length,
    };
  };
  refreshRuntimeAttention(true);
  // Listen synchronously at startup; reads wait for trusted storage initialization.
  chrome.storage.onChanged.addListener((changes, area) => {
    const keys =
      area === 'local'
        ? [
            'tasks',
            'gateways',
            'adapters',
            'debug-mode',
            'split-windows',
            'ai-window',
            'tab-activation',
            'marketplace-download-enabled',
          ]
        : area === 'session'
          ? ['runtime']
          : [];
    if (keys.some((key) => Object.hasOwn(changes, key))) {
      liveReader.invalidate();
      notifications.dirty('live');
    }
    // Discovered tools change the active tab's badge count.
    if (area === 'session' && changes['runtime']) {
      const before = safeParse(SessionStoreSchema, changes['runtime'].oldValue);
      const after = safeParse(SessionStoreSchema, changes['runtime'].newValue);
      if (
        !before.success ||
        !after.success ||
        JSON.stringify(before.output.tools) !==
          JSON.stringify(after.output.tools)
      )
        void refreshToolbarBadge();
      if (
        !before.success ||
        !after.success ||
        JSON.stringify(before.output.tabs) !== JSON.stringify(after.output.tabs)
      )
        refreshRuntimeAttention();
    }
    if (
      area === 'local' &&
      (Object.hasOwn(changes, 'tasks') || Object.hasOwn(changes, 'gateways'))
    )
      refreshRuntimeAttention();
    if (area === 'local' && Object.hasOwn(changes, 'adapters'))
      refreshRuntimeAttention(true);
  });
  void ready.then(() => refreshToolbarBadge()).catch(() => {});
  const boot = async () => {
    await ready;
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
    await chrome.alarms.create('bridge-reconnect', { periodInMinutes: 0.5 });
    await bridge.reconnect();
  };
  chrome.permissions.onAdded.addListener((permissions) => {
    if (permissions.origins?.length) void refreshToolbarBadge();
    if (permissions.permissions?.includes(SITE_POPUP_PERMISSION))
      void ready.then(() => sitePopups.reconcile()).catch(() => {});
    liveReader.invalidate();
    notifications.dirty('live');
    refreshRuntimeAttention();
  });
  chrome.permissions.onRemoved.addListener((permissions) => {
    if (permissions.origins?.length) void refreshToolbarBadge();
    if (
      permissions.origins?.length ||
      permissions.permissions?.includes(SITE_POPUP_PERMISSION)
    )
      void ready.then(() => sitePopups.reconcile()).catch(() => {});
    liveReader.invalidate();
    notifications.dirty('live');
    refreshRuntimeAttention();
    if (!permissions.origins?.length) return;
    void runtime.permissionsRemoved(permissions.origins).catch(() => {
      bridge.status = 'error';
    });
  });
  const invalidateWorkspace = () => {
    liveReader.invalidate();
    notifications.dirty('live');
  };
  const reportRuntimeError = () => {
    bridge.status = 'error';
  };
  const workspaceChanged = () => {
    invalidateWorkspace();
    void runtime.reconcile().catch(reportRuntimeError);
  };
  chrome.tabs.onCreated.addListener((tab) => {
    if (tab.openerTabId !== undefined || tab.groupId >= 0) workspaceChanged();
    else invalidateWorkspace();
  });
  chrome.tabs.onMoved.addListener(workspaceChanged);
  chrome.tabs.onAttached.addListener(workspaceChanged);
  chrome.tabs.onDetached.addListener(workspaceChanged);
  let reviewTab: { tabId: number; offerId: string } | undefined;
  function closeReview(offerId: string) {
    if (!offers.closeReview(offerId)) return;
    reviewTab = undefined;
    pendingReview = undefined;
    liveReader.invalidate();
    notifications.dirty('live', 'adapters');
  }
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (embeddedReview?.tabId === tabId) embeddedReview = undefined;
    if (reviewTab?.tabId === tabId) closeReview(reviewTab.offerId);
    if (committedPopupSites?.tabId === tabId) committedPopupSites = undefined;
    workspaceChanged();
    badgeRequests.delete(tabId);
  });
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    void chrome.tabs
      .get(tabId)
      .then(updateBadge)
      .catch(() => {});
  });
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    const groupChanged =
      'groupId' in change && Reflect.get(change, 'groupId') !== undefined;
    const navigated = change.status === 'loading' || change.url !== undefined;
    if (navigated || (tab.active && change.status === 'complete'))
      void updateBadge(tab);
    if (navigated) {
      invalidateWorkspace();
      if (runtimeAttention.relevantTab(tabId)) refreshRuntimeAttention();
      // Invalidation and late adoption share a single serialized scan.
      const openedTarget =
        groupChanged ||
        (change.url !== undefined &&
          (tab.openerTabId !== undefined || tab.groupId >= 0));
      void runtime.invalidate(tabId, openedTarget).catch(reportRuntimeError);
    } else if (groupChanged) workspaceChanged();
    else if (change.title !== undefined) invalidateWorkspace();
  });
  chrome.tabGroups.onRemoved.addListener(workspaceChanged);
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'bridge-reconnect')
      void bridge.reconnect().catch(() => {
        bridge.status = 'error';
      });
  });
  // Static MV3 content scripts do not inject into already-open tabs when an extension is
  // installed or reloaded. Inject the bridge once per browser/extension session (session
  // storage is cleared on install, reload, and browser restart, but survives ordinary
  // worker suspension) and on `onInstalled`, strictly into already-open matching detail/
  // version tabs so the page receives `ready` without a manual refresh.
  async function injectMarketplaceBridgeIntoOpenTabs(): Promise<void> {
    const origins = offers.allowedOrigins();
    if (!origins.length) return;
    const scriptFile =
      chrome.runtime.getManifest().content_scripts?.[0]?.js?.[0];
    if (!scriptFile) return;
    try {
      const tabs = await chrome.tabs.query({
        url: origins.flatMap(offerContentScriptMatches),
      });
      for (const tab of tabs) {
        if (
          tab.id === undefined ||
          typeof tab.url !== 'string' ||
          !origins.some((origin) =>
            parseMarketplaceDetailUrl(origin, tab.url ?? '', {
              allowHttp: true,
            }),
          )
        )
          continue;
        await chrome.scripting
          .executeScript({
            target: { tabId: tab.id, frameIds: [0] },
            files: [scriptFile],
          })
          .catch(() => {});
      }
    } catch {
      // Ignore transient tab-query errors during startup/install.
    }
  }
  async function bootstrapMarketplaceBridgeTabs(): Promise<void> {
    if (!designatedOrigin) return;
    const key = 'marketplace-bridge-bootstrapped';
    try {
      const stored = (await chrome.storage.session.get(key))[key];
      if (stored === true) return;
      await chrome.storage.session.set({ [key]: true });
    } catch {
      return;
    }
    await injectMarketplaceBridgeIntoOpenTabs();
  }
  chrome.runtime.onInstalled.addListener(() => {
    void ready.then(bootstrapMarketplaceBridgeTabs).catch(() => {});
  });
  let nextPermissionTabAt = 0;
  let embeddedReview:
    | {
        tabId: number;
        token: string;
        origin: string;
        documentId?: string;
      }
    | undefined;
  let committedPopupSites: { tabId: number; patterns: Set<string> } | undefined;
  // Messages from our own isolated-world marketplace content script (`<origin>/adapters/*`)
  // and from trusted extension panel pages (`/sidepanel.html`, `/options.html`, `/popup.html`).
  // Web-page bridge messages are validated strictly as untrusted input using Chrome's
  // authoritative `sender.origin` / `sender.url` and never reach panel commands.
  chrome.runtime.onMessage.addListener(
    (message: unknown, sender, sendResponse) => {
      if (
        message === 'marketplace.active' &&
        sender.id === chrome.runtime.id &&
        sender.frameId === 0 &&
        sender.tab
      ) {
        void ready
          .then(() =>
            sendResponse(
              !!sender.origin && offers.allowedSource(sender.origin),
            ),
          )
          .catch(() => sendResponse(false));
        return true;
      }
      const bridgeMessage = safeParse(
        MarketplaceInternalBridgeRequestSchema,
        message,
      );
      if (bridgeMessage.success) {
        if (
          sender.id !== chrome.runtime.id ||
          sender.tab === undefined ||
          sender.frameId !== 0 ||
          typeof sender.url !== 'string' ||
          sender.url === ''
        ) {
          sendResponse({ ok: false, code: 'ADAPTER_OFFER_REJECTED' });
          return false;
        }
        let senderUrl: URL;
        try {
          senderUrl = new URL(sender.url);
        } catch {
          sendResponse({ ok: false, code: 'ADAPTER_OFFER_REJECTED' });
          return false;
        }
        const senderOrigin = sender.origin ?? senderUrl.origin;
        // Both status and offer handlers check membership after ready restores the list.
        if (senderUrl.origin !== senderOrigin) {
          sendResponse({ ok: false, code: 'ADAPTER_OFFER_REJECTED' });
          return false;
        }
        const respond = (response: unknown) => {
          try {
            sendResponse(response);
          } catch {
            // The page navigated away; there is nothing to report and nothing to retry.
          }
        };
        const tabId = sender.tab.id;
        if (tabId === undefined) return false;
        const showReview = (payload: unknown) => {
          const token = crypto.randomUUID();
          embeddedReview = { tabId, token, origin: senderOrigin };
          respond({ token, payload });
        };
        const rawSenderUrl = sender.url;
        const payload = bridgeMessage.output.payload;
        if (payload.type === 'adapter.status') {
          const adapterId = payload.adapterId;
          void (async () => {
            try {
              await ready;
              const response = await queryMarketplaceAdapterStatus({
                isAllowedSource: (origin) => offers.allowedSource(origin),
                senderOrigin,
                senderUrl: rawSenderUrl,
                adapterId,
                extensionVersion: chrome.runtime.getManifest().version,
                hasDownloadPermission: hasMarketplaceDownloadPermission,
                allowHttp: true,
                findInstalled: async (id) => {
                  const record = (await adapters.records()).find(
                    (item) => item.manifest.id === id,
                  );
                  return record
                    ? {
                        version: record.manifest.version,
                        packageDigest: record.packageDigest,
                        enabled: record.enabled,
                      }
                    : undefined;
                },
              });
              respond(response);
            } catch {
              respond({ ok: false, code: 'INTERNAL_ERROR' });
            }
          })();
          return true;
        }
        void (async () => {
          try {
            await ready;
            const pending = await offers.accept({
              offer: payload,
              origin: senderOrigin,
            });
            liveReader.invalidate();
            notifications.dirty('live', 'adapters');
            reviewTab = { tabId, offerId: pending.offerId };
            showReview({ ok: true, name: pending.name });
          } catch (error) {
            const code = offerFailureCode(error);
            if (code === 'HOST_PERMISSION_REQUIRED') {
              const now = performance.now();
              if (now >= nextPermissionTabAt) {
                nextPermissionTabAt = now + OFFER_MIN_INTERVAL_MS;
                if (
                  (await marketplaceDownload.get()) &&
                  offers.allowedSource(senderOrigin) &&
                  !offers.current()
                )
                  return showReview({ ok: false, code });
              }
            }
            respond({ ok: false, code });
          }
        })();
        return true;
      }
      const session = embeddedReview;
      const fromReview =
        sender.frameId === 0
          ? isExactPanelSender(sender, '/review.html')
          : session?.documentId !== undefined &&
            sender.documentId === session.documentId &&
            sender.tab?.id === session.tabId &&
            isExactPanelSender(sender, '/market-review.html');
      if (!fromReview && !isPanelSender(sender)) return false;
      const handle = async () => {
        await ready;
        const fromPopup = isExactPanelSender(sender, '/popup.html');
        const fromOptions = isExactPanelSender(sender, '/options.html');
        if (safeParse(GatewayDiagnosticRequestSchema, message).success) {
          if (!fromOptions) throw new RuntimeFailure('INVALID_ARGUMENT');
          const [adapters, scripts] = await Promise.all([
            adapterViews(true),
            userScriptsAvailable(),
          ]);
          return parse(GatewayDiagnosticsSchema, {
            status: bridge.diagnosticStatus(),
            userScriptsAvailable: scripts,
            enabledAdapters: adapters.filter((item) => item.enabled).length,
            damagedAdapters: adapters.filter(
              (item) => item.integrity === 'failed',
            ).length,
          });
        }
        if (fromReview) {
          if (safeParse(ReviewReadSchema, message).success) {
            const active = offers.current();
            const designatedOrigin =
              sender.frameId === 0
                ? (active?.provenance.origin ?? offers.allowedOrigins()[0])
                : session?.origin;
            if (active && sender.tab?.id !== undefined)
              reviewTab = { tabId: sender.tab.id, offerId: active.offerId };
            const [views, scripts, downloadEnabled] = await Promise.all([
              adapterViews(true),
              userScriptsAvailable(),
              designatedOrigin
                ? hasMarketplaceDownloadPermission(designatedOrigin)
                : false,
            ]);
            const review = currentReviewProjection(views);
            const pending = offerProjection();
            if (
              sender.frameId !== 0 &&
              (session !== embeddedReview ||
                (pending && pending.provenance.origin !== designatedOrigin))
            )
              throw new RuntimeFailure('INVALID_ARGUMENT');
            return parse(ReviewResponseSchema, {
              ok: true,
              data: {
                userScriptsAvailable: scripts,
                adapters: views.filter(
                  (item) => item.manifest.id === pending?.manifest.id,
                ),
                ...(review
                  ? { adapterOfferReview: review }
                  : pending
                    ? { pendingAdapterOffer: pending }
                    : {}),
                ...(designatedOrigin
                  ? {
                      // Reviews only receive the origin that initiated this handoff.
                      marketplaces: [
                        { origin: designatedOrigin, downloadEnabled },
                      ],
                    }
                  : {}),
              },
            });
          }
          const parsed = safeParse(PanelRequestSchema, message);
          if (!parsed.success) throw new RuntimeFailure('INVALID_ARGUMENT');
          const command = parsed.output;
          if (command.method === 'site.grant_verify' && command.allowPopups) {
            const pattern = siteGrantPattern(command.grant);
            if (
              !committedPopupSites ||
              sender.tab?.id !== committedPopupSites.tabId ||
              !committedPopupSites.patterns.delete(pattern)
            )
              throw new RuntimeFailure('INVALID_ARGUMENT');
            await sitePopups.allow(pattern);
            return { ok: true };
          }
          if (
            command.method !== 'adapter.offer_review' &&
            command.method !== 'adapter.offer_commit' &&
            command.method !== 'adapter.offer_dismiss'
          )
            throw new RuntimeFailure('INVALID_ARGUMENT');
        }
        const read = safeParse(PanelReadRequestSchema, message);
        if (read.success) {
          const request = read.output;
          if (
            fromPopup &&
            request.section !== 'live' &&
            request.section !== 'adapters'
          )
            throw new RuntimeFailure('INVALID_ARGUMENT');
          if (request.section !== 'activity' && request.cursor)
            throw new RuntimeFailure('INVALID_ARGUMENT');
          if (fromPopup && request.section === 'live')
            void refreshToolbarBadge();
          const page =
            request.section === 'live'
              ? { section: 'live', data: await liveReader.read() }
              : request.section === 'adapters'
                ? { section: 'adapters', data: await adapterViews(true) }
                : {
                    section: 'activity',
                    data: await readActivity(request.cursor),
                  };
          return parse(PanelReadResponseSchema, { ok: true, page });
        }
        // The toolbar popup is strictly read-only; it can never issue mutations.
        if (fromPopup) throw new RuntimeFailure('INVALID_ARGUMENT');
        const history = safeParse(HistoryRequestSchema, message);
        if (history.success) {
          if (!isExactPanelSender(sender, '/sidepanel.html'))
            throw new RuntimeFailure('INVALID_ARGUMENT');
          const command = history.output;
          if (command.method === 'history.delete') {
            await runtime.deleteHistory(command.taskIds, command.closeTabs);
            await chrome.storage.local.remove(
              command.taskIds.map((id) => 'workspace:' + id),
            );
            liveReader.invalidate();
            notifications.dirty('live');
            return parse(HistoryResponseSchema, {
              ok: true,
              ids: command.taskIds,
            });
          }
          const tasks = await repository.loadTasks();
          return parse(HistoryResponseSchema, {
            ok: true,
            ids: tasks
              .filter(
                (t) =>
                  t.state.status === 'COMPLETED' || t.state.status === 'FAILED',
              )
              .map((t) => t.id),
          });
        }
        const request = parse(PanelRequestSchema, message);
        if (!fromReview && request.method.startsWith('adapter.offer_'))
          throw new RuntimeFailure('INVALID_ARGUMENT');
        if (
          (request.method === 'debug_mode.set' ||
            request.method === 'split_windows.set' ||
            request.method === 'ai_window.set' ||
            request.method === 'tab_activation.set' ||
            request.method === 'marketplace.select' ||
            request.method === 'marketplace.remove' ||
            request.method === 'marketplace_download.set') &&
          !fromOptions
        )
          throw new RuntimeFailure('INVALID_ARGUMENT');
        // The panel performs the actual chrome.permissions.request so the user
        // gesture is genuine. The worker verifies Chrome granted the pattern
        // and applies the scoped popup setting before reporting success.
        if (
          (request.method === 'site.grant_verify' ||
            request.method === 'site.grant_remove') &&
          !fromOptions
        )
          throw new RuntimeFailure('INVALID_ARGUMENT');
        if (request.method === 'site.grant_verify') {
          const pattern = siteGrantPattern(request.grant);
          if (!(await chrome.permissions.contains({ origins: [pattern] })))
            throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
          if (request.allowPopups) await sitePopups.allow(pattern);
          liveReader.invalidate();
        }
        if (request.method === 'site.grant_remove') {
          const pattern = siteGrantPattern(request.grant);
          await chrome.permissions.remove({ origins: [pattern] });
          await sitePopups.reconcile(pattern);
          liveReader.invalidate();
        }
        const siteAccessReview =
          request.method === 'tab.permission_review' ||
          request.method === 'tab.permission_verify'
            ? await runtime.reviewSiteAccess(
                request.taskId,
                request.tabId,
                request.origin,
                request.method === 'tab.permission_verify',
              )
            : undefined;
        if (
          request.method === 'tab.permission_verify' &&
          request.allowPopups &&
          siteAccessReview
        )
          await sitePopups.allow(
            sitePermissionPattern(siteAccessReview.origin),
          );
        if (request.method === 'tab.control')
          await runtime.controlTab(
            request.taskId,
            request.tabId,
            request.action,
          );
        if (request.method === 'workspace.restore') {
          if (!isExactPanelSender(sender, '/sidepanel.html'))
            throw new RuntimeFailure('INVALID_ARGUMENT');
          await runtime.restorePages(request.taskId, request.pages);
        }
        if (request.method === 'task.control')
          await runtime.controlTask(request.taskId, request.action);
        if (request.method === 'task.delete') {
          await runtime.deleteTask(request.taskId);
          await chrome.storage.local.remove('workspace:' + request.taskId);
        }
        if (
          request.method === 'adapter.install' ||
          request.method === 'adapter.update'
        )
          await runtime.control(async () => {
            if (
              !(await chrome.permissions.contains({
                origins: adapterPermissionPatterns(request.package.manifest),
              }))
            )
              throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
            if (request.method === 'adapter.update')
              await adapters.update(
                request.package,
                request.reviewedDigest,
                request.expected,
              );
            else
              await adapters.install(request.package, request.reviewedDigest);
          });
        if (request.method === 'adapter.enable')
          await runtime.control(async () => {
            if (request.enabled) {
              const record = (await adapters.records()).find(
                (item) => item.manifest.id === request.id,
              );
              if (!record) throw new RuntimeFailure('ADAPTER_NOT_AVAILABLE');
              if (
                !(await chrome.permissions.contains({
                  origins: adapterPermissionPatterns(record.manifest),
                }))
              )
                throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
            }
            await adapters.enable(request.id, request.enabled);
          });
        if (request.method === 'adapter.remove')
          await runtime.control(() => adapters.remove(request.id));
        // Binds a staged offer to the installation state read right now. The panel cannot
        // choose the mode: an existing record makes this an update.
        if (request.method === 'adapter.offer_review') {
          const existing = (await adapters.records()).find(
            (item) => item.manifest.id === offers.current()?.pack.manifest.id,
          );
          pendingReview = offers.review_(
            request.offerId,
            existing
              ? {
                  revision: existing.revision,
                  packageDigest: existing.packageDigest,
                  enabled: existing.enabled,
                }
              : null,
          );
        }
        if (request.method === 'adapter.offer_commit') {
          const bound = offers.takeReview(request.reviewId);
          if (bound.packageDigest !== request.reviewedDigest)
            throw new RuntimeFailure('ADAPTER_INTEGRITY_FAILED');
          await runtime.control(async () => {
            // Every authoritative check happens inside the serialized queue and after any
            // asynchronous preparation: the review identity and deadline, the live market
            // grant, the target-site grants and the installation baseline.
            const records = await adapters.records();
            const existing = records.find(
              (item) => item.manifest.id === bound.pack.manifest.id,
            );
            if (
              (bound.before === null) !== (existing === undefined) ||
              (existing &&
                bound.before &&
                (existing.revision !== bound.before.revision ||
                  existing.packageDigest !== bound.before.packageDigest ||
                  existing.enabled !== bound.before.enabled))
            )
              throw new RuntimeFailure('REVIEW_CHANGED');
            if (
              !(await hasMarketplaceDownloadPermission(
                bound.provenance.origin,
              )) ||
              !(await chrome.permissions.contains({
                origins: adapterPermissionPatterns(bound.pack.manifest),
              }))
            )
              throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
            try {
              await adapters.commit(bound.pack, bound.packageDigest, {
                provenance: bound.provenance,
                expected: existing
                  ? {
                      revision: existing.revision,
                      packageDigest: existing.packageDigest,
                      enabled: existing.enabled,
                    }
                  : undefined,
              });
            } catch (error) {
              // A pre-commit failure keeps the previous installation. The offer may still
              // be reviewable, but its review identity stays consumed, so the user must
              // review it again explicitly. Only re-stage if the commit did not land.
              const after = (await adapters.records().catch(() => [])).find(
                (item) => item.manifest.id === bound.pack.manifest.id,
              );
              const landed =
                after?.packageDigest === bound.packageDigest &&
                after.revision !== existing?.revision;
              if (landed) offers.dismiss(bound.offerId);
              else offers.keepPendingAfterFailure(bound);
              throw error;
            }
          });
          if (offers.dismiss(bound.offerId)) {
            pendingReview = undefined;
            reviewTab = undefined;
          }
          committedPopupSites =
            sender.tab?.id === undefined
              ? undefined
              : {
                  tabId: sender.tab.id,
                  patterns: new Set(
                    adapterPermissionPatterns(bound.pack.manifest).filter(
                      (pattern) =>
                        bound.pack.manifest.schemaVersion !== 1 ||
                        !bound.pack.manifest.excludeMatches.includes(pattern),
                    ),
                  ),
                };
        }
        if (request.method === 'adapter.offer_dismiss') {
          closeReview(request.offerId);
        }
        if (request.method === 'gateway.remove')
          await bridge.remove(request.id);
        if (request.method === 'gateway.reconnect')
          await bridge.reconnect(request.id);
        if (request.method === 'panel.configure')
          await bridge.configure(request.settings);
        if (request.method === 'split_windows.set')
          await chrome.storage.local.set({ 'split-windows': request.enabled });
        if (request.method === 'ai_window.set')
          await chrome.storage.local.set({ 'ai-window': request.enabled });
        if (request.method === 'tab_activation.set')
          await chrome.storage.local.set({ 'tab-activation': request.mode });
        if (request.method === 'debug_mode.set')
          await debugMode.set(request.enabled);
        if (
          request.method === 'marketplace.select' ||
          request.method === 'marketplace.remove'
        )
          await runtime.control(() =>
            changeMarket(
              request.origin,
              request.method === 'marketplace.select',
            ),
          );
        if (request.method === 'marketplace_download.set')
          await marketplaceDownload.set(request.enabled);
        // Discovery only produces an offer for review; it never pairs on its own.
        const pairing =
          request.method === 'pairing.discover'
            ? await new PairingDiscovery().find(chrome.runtime.id)
            : undefined;
        const readOnlyCommand =
          request.method === 'panel.snapshot' ||
          request.method === 'tab.permission_review' ||
          request.method === 'pairing.discover';
        const adapterCommand = request.method.startsWith('adapter.');
        if (!readOnlyCommand) liveReader.invalidate();
        if (
          request.method === 'adapter.offer_review' ||
          request.method === 'adapter.offer_commit' ||
          request.method === 'adapter.offer_dismiss'
        )
          notifications.dirty('live', 'adapters');
        if (fromReview) return { ok: true };
        // The staged offer and its review are projected from worker state on every
        // response, so an expired or consumed offer disappears without the panel acting.
        if (request.method !== 'adapter.offer_review' && !offers.current())
          pendingReview = undefined;
        const [adapterList, liveData, activityList] = await Promise.all([
          adapterViews(adapterCommand || request.method === 'panel.snapshot'),
          liveReader.read(),
          activity.list(),
        ]);
        const stagedOffer = offerProjection();
        const reviewProjection = currentReviewProjection(adapterList);
        return parse(PanelResponseSchema, {
          ok: true,
          ...(siteAccessReview ? { siteAccessReview } : {}),
          ...(pairing ? { pairing } : {}),
          snapshot: {
            ...liveData,
            adapters: adapterList,
            activity: activityList,
            ...(stagedOffer ? { pendingAdapterOffer: stagedOffer } : {}),
            ...(reviewProjection
              ? { adapterOfferReview: reviewProjection }
              : {}),
          },
        });
      };
      void handle().then(
        (response) => {
          if (
            encoder.encode(JSON.stringify(response)).length >
            MAX_RPC_BYTES - 4096
          )
            sendResponse({
              ok: false,
              error: safeError(new RuntimeFailure('RESPONSE_TOO_LARGE')),
            });
          else sendResponse(response);
        },
        (error) => sendResponse({ ok: false, error: safeError(error) }),
      );
      return true;
    },
  );
  void boot().catch(() => {
    bridge.status = 'error';
  });
});

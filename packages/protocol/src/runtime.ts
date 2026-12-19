import {
  CursorSchema,
  MAX_ACTIVITY_PAGE_ITEMS,
  MAX_TRACE_EVENTS,
  TraceEventSchema,
  PageFaultSchema,
  TraceListSchema,
} from './activity.js';
import {
  RuntimeAttentionSchema,
  AttentionPanelRequestSchema,
  SiteAccessReviewSchema,
  SiteGrantSchema,
} from './attention.js';
import { PairingOfferSchema } from './bridge.js';
import { GatewayIdSchema, MAX_GATEWAYS } from './gateway.js';
import { TASK_CONTROL_ACTIONS } from '@agent-tabset/domain';
import {
  AdapterManifestSchema,
  AdapterPanelRequestSchema,
  AdapterReviewIdSchema,
  AdapterSourceSchema,
  AdapterViewSchema,
  DigestSchema,
  MarketplaceProvenanceSchema,
  OfferIdSchema,
} from './adapter.js';
import * as v from 'valibot';
import { ErrorCodeSchema, ProtocolErrorSchema } from './errors.js';
import { BridgeSettingsSchema } from './bridge.js';
import {
  ClientIdentitySchema,
  TaskSchema,
  ToolDescriptorSchema,
} from './models.js';
import {
  ConnectionIdSchema,
  NonceSchema,
  JsonObjectSchema,
  JsonValueSchema,
  OriginSchema,
  RuntimeIdSchema,
  TaskIdSchema,
  TimestampSchema,
  WebUrlSchema,
} from './primitives.js';

import { MAX_LIST_ITEMS } from './rpc.js';

export const HistoryRequestSchema = v.variant('method', [
  v.strictObject({ method: v.literal('history.index') }),
  v.strictObject({
    method: v.literal('history.delete'),
    taskIds: v.pipe(
      v.array(TaskIdSchema),
      v.minLength(1),
      v.maxLength(MAX_LIST_ITEMS),
      v.check((ids) => new Set(ids).size === ids.length),
    ),
    closeTabs: v.boolean(),
  }),
]);
export const HistoryResponseSchema = v.variant('ok', [
  v.strictObject({
    ok: v.literal(true),
    ids: v.pipe(v.array(TaskIdSchema), v.maxLength(MAX_LIST_ITEMS)),
  }),
  v.strictObject({ ok: v.literal(false), error: ProtocolErrorSchema }),
]);

export const RuntimeTabSchema = v.strictObject({
  tabId: RuntimeIdSchema,
  groupId: v.pipe(v.number(), v.safeInteger(), v.minValue(-1)),
  windowId: RuntimeIdSchema,
  url: v.exactOptional(WebUrlSchema),
  title: v.exactOptional(v.pipe(v.string(), v.maxLength(200))),
});
export type RuntimeTab = v.InferOutput<typeof RuntimeTabSchema>;
export const MembershipSchema = v.strictObject({
  taskId: TaskIdSchema,
  tabId: RuntimeIdSchema,
  groupId: RuntimeIdSchema,
  attachedAt: TimestampSchema,
  membership: v.picklist(['attached', 'detached']),
});
export type Membership = v.InferOutput<typeof MembershipSchema>;
export const TaskStoreSchema = v.pipe(
  v.strictObject({
    version: v.literal(2),
    tasks: v.pipe(v.array(TaskSchema), v.maxLength(1000)),
  }),
  v.check(
    (store) =>
      new Set(store.tasks.map((task) => task.id)).size === store.tasks.length,
  ),
);
export const SessionStoreSchema = v.pipe(
  v.strictObject({
    version: v.literal(1),
    tabs: v.pipe(v.array(MembershipSchema), v.maxLength(1000)),
    tools: v.pipe(v.array(ToolDescriptorSchema), v.maxLength(1000)),
  }),
  v.check((session) => {
    const tabIds = new Set<number>();
    const groups = new Map<number, string>();
    const taskGroups = new Map<string, number>();
    for (const tab of session.tabs) {
      if (tabIds.has(tab.tabId)) return false;
      tabIds.add(tab.tabId);
      if (tab.membership === 'attached') {
        if (groups.has(tab.groupId) && groups.get(tab.groupId) !== tab.taskId)
          return false;
        if (
          taskGroups.has(tab.taskId) &&
          taskGroups.get(tab.taskId) !== tab.groupId
        )
          return false;
        groups.set(tab.groupId, tab.taskId);
        taskGroups.set(tab.taskId, tab.groupId);
      }
    }
    return (
      new Set(session.tools.map((tool) => tool.id)).size ===
      session.tools.length
    );
  }),
);
export type SessionStore = v.InferOutput<typeof SessionStoreSchema>;
const StatsSchema = v.strictObject({
  requests: RuntimeIdSchema,
  toolCalls: RuntimeIdSchema,
  errors: RuntimeIdSchema,
  lastResponseAt: v.exactOptional(TimestampSchema),
});
export const SESSION_PROTOCOL = 'agent-tabset.sessions.v2';
export const SessionCloseSchema = v.strictObject({
  type: v.literal('sessions.close'),
  connectionId: ConnectionIdSchema,
});
export const SessionChallengeSchema = v.strictObject({
  type: v.literal('sessions.challenge'),
  nonce: NonceSchema,
  proof: NonceSchema,
});
export const SessionProofSchema = v.strictObject({
  type: v.literal('sessions.proof'),
  proof: NonceSchema,
});
export const MAX_AGENT_SESSIONS = 256;
const AgentSessionsSchema = v.pipe(
  v.array(
    v.strictObject({
      number: RuntimeIdSchema,
      type: ClientIdentitySchema.entries.type,
      busy: v.boolean(),
      stats: StatsSchema,
    }),
  ),
  v.maxLength(MAX_AGENT_SESSIONS),
);
export type AgentSessions = v.InferOutput<typeof AgentSessionsSchema>;
export const SessionUpdateSchema = v.strictObject({
  type: v.literal('sessions.update'),
  sessions: AgentSessionsSchema,
});
export const ActiveConnectionSchema = v.strictObject({
  connectionId: ConnectionIdSchema,
  client: ClientIdentitySchema,
  stats: v.exactOptional(StatsSchema),
});
export type ActiveConnection = v.InferOutput<typeof ActiveConnectionSchema>;
export const GatewayConnectionSchema = v.strictObject({
  gatewayId: GatewayIdSchema,
  port: BridgeSettingsSchema.entries.port,
  status: v.picklist(['connecting', 'connected', 'error']),
  retry: v.exactOptional(
    v.strictObject({
      attempts: RuntimeIdSchema,
      next: TimestampSchema,
      cause: v.picklist(['switch', 'closed', 'transport', 'authentication']),
    }),
  ),
  connection: v.exactOptional(ActiveConnectionSchema),
  sessions: v.exactOptional(AgentSessionsSchema),
  owners: v.exactOptional(
    v.pipe(v.array(ConnectionIdSchema), v.maxLength(MAX_AGENT_SESSIONS)),
  ),
});
export type GatewayConnection = v.InferOutput<typeof GatewayConnectionSchema>;
export const TabActivationSchema = v.picklist([
  'smart',
  'always',
  'background',
]);
export const GatewayDiagnosticRequestSchema = v.strictObject({
  method: v.literal('gateway.diagnose'),
});
export const GatewayDiagnosticsSchema = v.strictObject({
  status: v.picklist([
    'unpaired',
    'offline',
    'waiting',
    'authenticated',
    'error',
  ]),
  userScriptsAvailable: v.boolean(),
  enabledAdapters: RuntimeIdSchema,
  damagedAdapters: RuntimeIdSchema,
});
export type GatewayDiagnostics = v.InferOutput<typeof GatewayDiagnosticsSchema>;
export const WorkspacePagesSchema = v.pipe(
  v.array(
    v.pipe(
      WebUrlSchema,
      v.check((raw) => {
        const url = new URL(raw);
        return raw === url.origin + url.pathname;
      }),
    ),
  ),
  v.maxLength(20),
);
export const PanelRequestSchema = v.variant('method', [
  v.strictObject({
    method: v.literal('split_windows.set'),
    enabled: v.boolean(),
  }),
  v.strictObject({ method: v.literal('ai_window.set'), enabled: v.boolean() }),
  v.strictObject({
    method: v.literal('tab_activation.set'),
    mode: TabActivationSchema,
  }),
  AttentionPanelRequestSchema,
  AdapterPanelRequestSchema,
  v.strictObject({ method: v.literal('panel.snapshot') }),
  v.strictObject({ method: v.literal('gateway.remove'), id: GatewayIdSchema }),
  v.strictObject({
    method: v.literal('gateway.reconnect'),
    id: GatewayIdSchema,
  }),
  v.strictObject({
    method: v.literal('tab.control'),
    taskId: TaskIdSchema,
    tabId: RuntimeIdSchema,
    action: v.picklist(['focus', 'close']),
  }),
  v.strictObject({
    method: v.literal('workspace.restore'),
    taskId: TaskIdSchema,
    pages: WorkspacePagesSchema,
  }),
  v.strictObject({
    method: v.literal('task.control'),
    taskId: TaskIdSchema,
    action: v.picklist(TASK_CONTROL_ACTIONS),
  }),
  // User-only cleanup: stops the task, closes its owned tabs and removes its record.
  v.strictObject({
    method: v.literal('task.delete'),
    taskId: TaskIdSchema,
  }),
  v.strictObject({
    method: v.literal('panel.configure'),
    settings: BridgeSettingsSchema,
  }),
  // Debug mode only changes what the panel renders. It never grants authority.
  v.strictObject({
    method: v.literal('debug_mode.set'),
    enabled: v.boolean(),
  }),
  // User-controlled Settings toggle enabling or pausing marketplace package downloads.
  v.strictObject({
    method: v.literal('marketplace.select'),
    origin: OriginSchema,
  }),
  v.strictObject({
    method: v.literal('marketplace_download.set'),
    enabled: v.boolean(),
  }),
  // Finds a local Gateway that is waiting to pair, and fetches its offer without
  // committing it. The panel then shows the offer for explicit user approval.
  v.strictObject({ method: v.literal('pairing.discover') }),
]);
export const ALL_SITE_ORIGINS = ['http://*/*', 'https://*/*'] as const;

const BrowserProgressSchema = v.strictObject({
  taskId: TaskIdSchema,
  operation: v.picklist(['opening', 'discovering', 'calling']),
  origin: v.exactOptional(OriginSchema),
});
export type BrowserProgress = v.InferOutput<typeof BrowserProgressSchema>;

export const PanelSnapshotSchema = v.strictObject({
  runtimeAttention: RuntimeAttentionSchema,
  connections: v.pipe(
    v.array(GatewayConnectionSchema),
    v.maxLength(MAX_GATEWAYS),
  ),
  adapters: v.array(AdapterViewSchema),
  userScriptsAvailable: v.boolean(),
  // `allSitesAccess` reports whether the user granted every HTTP(S) origin once
  // instead of granting sites one at a time. User-controlled; no MCP method can change it.
  debugMode: v.boolean(),
  splitWindows: v.optional(v.boolean(), false),
  aiWindow: v.optional(v.boolean(), false),
  tabActivation: v.optional(TabActivationSchema, 'smart'),
  allSitesAccess: v.boolean(),
  wideSiteOrigins: v.exactOptional(
    v.pipe(v.array(v.picklist(ALL_SITE_ORIGINS)), v.maxLength(2)),
  ),
  tabDetails: v.array(RuntimeTabSchema),
  activity: TraceListSchema,
  paired: v.boolean(),
  connection: v.picklist(['unpaired', 'connecting', 'connected', 'error']),
  // A package handed off by a marketplace page and fetched by this extension, awaiting
  // the user's review. The worker keeps the package itself, its provenance and the
  // deadline; the panel receives only this projection and can never hand a modified
  // package, origin or install mode back into the commit.
  pendingAdapterOffer: v.exactOptional(
    v.strictObject({
      offerId: OfferIdSchema,
      manifest: AdapterManifestSchema,
      sourceDigest: DigestSchema,
      packageDigest: DigestSchema,
      source: AdapterSourceSchema,
      expiresAt: TimestampSchema,
      provenance: MarketplaceProvenanceSchema,
    }),
  ),
  // The review generated for that offer, bound to one offer identity and to the
  // installation baseline that was read when the user opened it.
  adapterOfferReview: v.exactOptional(
    v.strictObject({
      reviewId: AdapterReviewIdSchema,
      offerId: OfferIdSchema,
      manifest: AdapterManifestSchema,
      sourceDigest: DigestSchema,
      packageDigest: DigestSchema,
      source: AdapterSourceSchema,
      expiresAt: TimestampSchema,
      provenance: MarketplaceProvenanceSchema,
      // null is a first installation; a record means this review replaces it. The panel
      // cannot select a different mode than the one the worker derived.
      before: v.nullable(AdapterViewSchema),
    }),
  ),
  // The marketplace origin this build designates, when it has one. A default build
  // reports nothing here and injects no marketplace content script at all.
  marketplace: v.exactOptional(
    v.strictObject({
      origin: v.pipe(v.string(), v.maxLength(2048)),
      choices: v.exactOptional(v.pipe(v.array(OriginSchema), v.maxLength(16))),
      packagePathPrefix: v.literal('/packages/'),
      downloadEnabled: v.boolean(),
    }),
  ),
  // Host grants the user manages from Settings. Read from Chrome, not from a
  // separate extension-owned store, so revocation outside the panel is reflected.
  siteGrants: v.pipe(v.array(SiteGrantSchema), v.maxLength(MAX_LIST_ITEMS)),
  browserProgress: v.exactOptional(v.array(BrowserProgressSchema)),
  tasks: v.array(TaskSchema),
  tabs: v.array(MembershipSchema),
  tools: v.array(ToolDescriptorSchema),
});
export const ReviewReadSchema = v.strictObject({
  method: v.literal('review.read'),
});
export const ReviewDataSchema = v.pick(PanelSnapshotSchema, [
  'pendingAdapterOffer',
  'adapterOfferReview',
  'marketplace',
  'userScriptsAvailable',
  'adapters',
]);
export type ReviewData = v.InferOutput<typeof ReviewDataSchema>;
export const ReviewResponseSchema = v.variant('ok', [
  v.strictObject({
    ok: v.literal(true),
    data: v.exactOptional(ReviewDataSchema),
  }),
  v.strictObject({ ok: v.literal(false), error: ProtocolErrorSchema }),
]);
export type PanelSnapshot = v.InferOutput<typeof PanelSnapshotSchema>;

export const PanelResponseSchema = v.variant('ok', [
  v.strictObject({
    ok: v.literal(true),
    snapshot: PanelSnapshotSchema,
    siteAccessReview: v.exactOptional(SiteAccessReviewSchema),
    // A discovered Gateway offer, shown for approval and never auto-committed.
    pairing: v.exactOptional(PairingOfferSchema),
  }),
  v.strictObject({ ok: v.literal(false), error: ProtocolErrorSchema }),
]);

export const NativeToolSchema = v.strictObject({
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  description: v.pipe(v.string(), v.maxLength(4096)),
  title: v.exactOptional(v.pipe(v.string(), v.maxLength(4096))),
  outputSchema: v.exactOptional(JsonObjectSchema),
  inputSchema: JsonObjectSchema,
  annotations: v.strictObject({
    debugging: v.exactOptional(v.boolean()),
    readOnlyHint: v.boolean(),
    consequentialHint: v.boolean(),
    untrustedContentHint: v.boolean(),
  }),
});
const NativeFailureSchema = v.strictObject({
  ok: v.literal(false),
  code: ErrorCodeSchema,
});
export const NativeDiscoverySchema = v.variant('ok', [
  v.strictObject({
    ok: v.literal(true),
    origin: OriginSchema,
    tools: v.pipe(v.array(NativeToolSchema), v.maxLength(1000)),
  }),
  NativeFailureSchema,
]);
export const NativeCallSchema = v.variant('ok', [
  v.strictObject({ ok: v.literal(true), value: JsonValueSchema }),
  v.strictObject({
    ...NativeFailureSchema.entries,
    fault: v.exactOptional(PageFaultSchema),
  }),
]);

export const PanelSectionSchema = v.picklist(['live', 'adapters', 'activity']);
export type PanelSection = v.InferOutput<typeof PanelSectionSchema>;
export const PanelDirtySchema = v.strictObject({
  type: v.literal('panel.dirty'),
  epoch: v.pipe(v.string(), v.uuid()),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  sections: v.pipe(v.array(PanelSectionSchema), v.minLength(1), v.maxLength(3)),
});
export const PanelLiveSnapshotSchema = v.omit(PanelSnapshotSchema, [
  'adapters',
  'activity',
]);
export type PanelLiveSnapshot = v.InferOutput<typeof PanelLiveSnapshotSchema>;
export const PanelReadRequestSchema = v.strictObject({
  method: v.literal('panel.read'),
  section: PanelSectionSchema,
  cursor: v.exactOptional(CursorSchema),
});
export const PanelReadResponseSchema = v.variant('ok', [
  v.strictObject({ ok: v.literal(false), error: ProtocolErrorSchema }),
  v.strictObject({
    ok: v.literal(true),
    page: v.variant('section', [
      v.strictObject({
        section: v.literal('live'),
        data: PanelLiveSnapshotSchema,
      }),
      v.strictObject({
        section: v.literal('adapters'),
        data: v.array(AdapterViewSchema),
      }),
      v.strictObject({
        section: v.literal('activity'),
        data: v.strictObject({
          items: v.pipe(
            v.array(TraceEventSchema),
            v.maxLength(MAX_ACTIVITY_PAGE_ITEMS),
          ),
          revision: DigestSchema,
          nextCursor: v.exactOptional(CursorSchema),
          total: v.pipe(
            v.number(),
            v.integer(),
            v.minValue(0),
            v.maxValue(MAX_TRACE_EVENTS),
          ),
        }),
      }),
    ]),
  }),
]);

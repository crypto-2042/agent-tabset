import * as v from 'valibot';
import { TaskIdSchema, RuntimeIdSchema, OriginSchema } from './primitives.js';
import { AdapterIdSchema } from './adapter.js';

export const RuntimeIssueSchema = v.variant('kind', [
  v.strictObject({
    kind: v.literal('permission_required'),
    taskId: TaskIdSchema,
    tabId: RuntimeIdSchema,
    origin: OriginSchema,
  }),
  v.strictObject({
    kind: v.literal('adapter_integrity'),
    adapterId: AdapterIdSchema,
  }),
  v.strictObject({ kind: v.literal('user_scripts_unavailable') }),
]);
export type RuntimeIssue = v.InferOutput<typeof RuntimeIssueSchema>;
export const RuntimeAttentionSchema = v.strictObject({
  source: v.literal('runtime'),
  available: v.boolean(),
  issues: v.pipe(v.array(RuntimeIssueSchema), v.maxLength(4096)),
});
export type RuntimeAttention = v.InferOutput<typeof RuntimeAttentionSchema>;
export function sitePermissionPattern(origin: string): string {
  const url = new URL(v.parse(OriginSchema, origin));
  return `${url.protocol}//${url.hostname}/*`;
}
export const SiteAccessReviewSchema = v.strictObject({
  taskId: TaskIdSchema,
  tabId: RuntimeIdSchema,
  origin: OriginSchema,
});
export type SiteAccessReview = v.InferOutput<typeof SiteAccessReviewSchema>;

// A user-managed host grant. Its scope is either one exact host or that host and its
// subdomains, so a site family can be authorized once instead of repeating a per-tab
// review. Chrome's leading-wildcard pattern covers the host itself and every
// subdomain, on all ports. Grants are always requested by an explicit user gesture.
export const SiteGrantSchema = v.strictObject({
  protocol: v.picklist(['http:', 'https:']),
  hostname: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(253),
    v.regex(/^[a-z0-9-]+(\.[a-z0-9-]+)*$/i),
  ),
  subdomains: v.boolean(),
});
export type SiteGrant = v.InferOutput<typeof SiteGrantSchema>;
export function siteGrantPattern(grant: SiteGrant): string {
  const value = v.parse(SiteGrantSchema, grant);
  return `${value.protocol}//${value.subdomains ? '*.' : ''}${value.hostname.toLowerCase()}/*`;
}
export function siteGrantLabel(grant: SiteGrant): string {
  const value = v.parse(SiteGrantSchema, grant);
  return `${value.hostname.toLowerCase()}${value.subdomains ? ' and subdomains' : ''}`;
}
// Parses a Chrome match pattern back into a grant. Anything else (a path-scoped or
// port-scoped pattern, or a non-HTTP scheme) is not a manageable site grant.
export function siteGrantFromPattern(pattern: string): SiteGrant | undefined {
  const match = /^(https?):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)\/\*$/i.exec(
    pattern,
  );
  if (!match?.[1] || !match[3]) return undefined;
  const result = v.safeParse(SiteGrantSchema, {
    protocol: `${match[1].toLowerCase()}:`,
    hostname: match[3].toLowerCase(),
    subdomains: match[2] !== undefined,
  });
  return result.success ? result.output : undefined;
}
export const AttentionPanelRequestSchema = v.variant('method', [
  v.strictObject({
    method: v.literal('tab.permission_review'),
    ...SiteAccessReviewSchema.entries,
  }),
  v.strictObject({
    method: v.literal('tab.permission_verify'),
    allowPopups: v.exactOptional(v.boolean()),
    ...SiteAccessReviewSchema.entries,
  }),
  // Records a grant the panel already obtained through chrome.permissions.request.
  // The panel performs the request so the user gesture is genuine; the worker only
  // verifies that Chrome actually granted it before reporting it.
  v.strictObject({
    method: v.literal('site.grant_verify'),
    allowPopups: v.exactOptional(v.boolean()),
    grant: SiteGrantSchema,
  }),
  v.strictObject({
    method: v.literal('site.grant_remove'),
    grant: SiteGrantSchema,
  }),
]);

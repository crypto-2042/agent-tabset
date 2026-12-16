import { isOfferId, isAdapterReviewId } from '@agent-tabset/domain';
import type { AdapterId, OfferId, AdapterReviewId } from '@agent-tabset/domain';
import * as v from 'valibot';
import {
  AdapterIdSchema,
  AdapterManifestSchema,
  AdapterManifestV1Schema,
  AdapterPackageSchema,
  AdapterToolDeclarationSchema,
  DigestSchema,
} from './adapter-package.js';

export const MAX_INSTALLED_ADAPTERS = 8;
export const AdapterRecordSchema = v.strictObject({
  manifest: AdapterManifestSchema,
  sourceDigest: DigestSchema,
  packageDigest: DigestSchema,
  revision: v.pipe(v.string(), v.uuid()),
  enabled: v.boolean(),
  installedAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

// Where an installation actually came from. Distribution metadata is not part of the
// executable package, so it never enters adapterDigests: changing where a package was
// downloaded from is only ever expressed by a new installation revision.
// `unknown` is what a migrated v1 record carries; it must not be read back as a claim
// that the copy arrived from the marketplace.
export const MarketplaceProvenanceSchema = v.strictObject({
  kind: v.literal('marketplace'),
  origin: v.pipe(v.string(), v.maxLength(2048)),
  packagePath: v.pipe(v.string(), v.maxLength(2048)),
});
export const AdapterProvenanceSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('unknown') }),
  v.strictObject({ kind: v.literal('local-import') }),
  MarketplaceProvenanceSchema,
]);
export type AdapterProvenance = v.InferOutput<typeof AdapterProvenanceSchema>;
export const AdapterRecordV2Schema = v.strictObject({
  ...AdapterRecordSchema.entries,
  provenance: AdapterProvenanceSchema,
});
function uniqueInstallations(store: {
  adapters: ReadonlyArray<{ manifest: { id: AdapterId }; revision: string }>;
}) {
  const { adapters } = store;
  return (
    new Set(adapters.map((item) => item.manifest.id)).size ===
      adapters.length &&
    new Set(adapters.map((item) => item.revision)).size === adapters.length
  );
}
export const AdapterStoreV1Schema = v.pipe(
  v.strictObject({
    version: v.literal(1),
    adapters: v.pipe(
      v.array(
        v.strictObject({
          ...AdapterRecordSchema.entries,
          manifest: AdapterManifestV1Schema,
        }),
      ),
      v.maxLength(MAX_INSTALLED_ADAPTERS),
    ),
  }),
  v.check((store) => uniqueInstallations(store)),
);
export const AdapterStoreSchema = v.pipe(
  v.strictObject({
    version: v.literal(2),
    adapters: v.pipe(
      v.array(AdapterRecordV2Schema),
      v.maxLength(MAX_INSTALLED_ADAPTERS),
    ),
  }),
  v.check((store) => uniqueInstallations(store)),
);
// The strict legacy reader accepts only v1. An unknown version or a v2 document that
// fails its own schema is rejected rather than reinterpreted as legacy.
export function parseAdapterStore(
  value: unknown,
): v.InferOutput<typeof AdapterStoreSchema> {
  const legacy = v.safeParse(AdapterStoreV1Schema, value);
  if (legacy.success)
    return {
      version: 2,
      adapters: legacy.output.adapters.map((record) => ({
        ...record,
        provenance: { kind: 'unknown' as const },
      })),
    };
  return v.parse(AdapterStoreSchema, value);
}
export type AdapterRecord = v.InferOutput<typeof AdapterRecordV2Schema>;
export const AdapterViewSchema = v.strictObject({
  ...AdapterRecordV2Schema.entries,
  integrity: v.picklist(['verified', 'failed']),
  toolDescriptions: v.exactOptional(
    v.record(
      AdapterToolDeclarationSchema.entries.name,
      v.pipe(v.string(), v.maxLength(4096)),
    ),
  ),
});
export const AdapterUpdateExpectedSchema = v.pick(AdapterRecordV2Schema, [
  'revision',
  'packageDigest',
  'enabled',
]);
export type AdapterUpdateExpected = v.InferOutput<
  typeof AdapterUpdateExpectedSchema
>;
export const OfferIdSchema = v.custom<OfferId>(isOfferId);
export const AdapterReviewIdSchema =
  v.custom<AdapterReviewId>(isAdapterReviewId);
export const AdapterPanelRequestSchema = v.variant('method', [
  v.strictObject({
    method: v.literal('adapter.update'),
    package: AdapterPackageSchema,
    reviewedDigest: DigestSchema,
    expected: AdapterUpdateExpectedSchema,
  }),
  v.strictObject({
    method: v.literal('adapter.install'),
    package: AdapterPackageSchema,
    reviewedDigest: DigestSchema,
  }),
  v.strictObject({
    method: v.literal('adapter.enable'),
    id: AdapterIdSchema,
    enabled: v.boolean(),
  }),
  v.strictObject({ method: v.literal('adapter.remove'), id: AdapterIdSchema }),
  // Turns the staged marketplace offer into a review bound to the current installation.
  v.strictObject({
    method: v.literal('adapter.offer_review'),
    offerId: OfferIdSchema,
  }),
  // Commits a review by identity only: the package, its provenance, the install mode and
  // the expected baseline all come from what the worker stored, never from the panel.
  v.strictObject({
    method: v.literal('adapter.offer_commit'),
    reviewId: AdapterReviewIdSchema,
    reviewedDigest: DigestSchema,
  }),
  // Discards the staged offer and any review derived from it, without installing.
  v.strictObject({
    method: v.literal('adapter.offer_dismiss'),
    offerId: OfferIdSchema,
  }),
]);

export type AdapterView = v.InferOutput<typeof AdapterViewSchema>;

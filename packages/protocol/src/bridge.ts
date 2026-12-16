import { PROTOCOL_VERSION } from './version.js';
import * as v from 'valibot';
import {
  ConnectionIdSchema,
  NonceSchema,
  RequestIdSchema,
} from './primitives.js';
export const ExtensionIdSchema = v.pipe(
  v.string(),
  v.length(32),
  v.regex(/^[a-p]{32}$/),
);
export const BridgePortSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1024),
  v.maxValue(65535),
);
export const BridgeSettingsSchema = v.strictObject({
  // Optional until an extension announces itself during pairing. The bridge cannot
  // start without it, because it validates the connecting Origin.
  extensionId: v.exactOptional(ExtensionIdSchema),
  port: BridgePortSchema,
  secret: NonceSchema,
});
export type BridgeSettings = v.InferOutput<typeof BridgeSettingsSchema>;
// Settings that are ready to serve: the extension identity is known. Parsing returns
// a value whose extensionId is a definite string, so callers need no re-check.
export const BoundBridgeSettingsSchema = v.pipe(
  BridgeSettingsSchema,
  v.check((settings) => settings.extensionId !== undefined),
);
export type BoundBridgeSettings = BridgeSettings & { extensionId: string };
export function parseBoundBridgeSettings(input: unknown): BoundBridgeSettings {
  // The schema guarantees the field is present; this accessor confines the assertion
  // to one place so no caller has to repeat it.
  return v.parse(BoundBridgeSettingsSchema, input) as BoundBridgeSettings;
}
export const CancelSchema = v.strictObject({
  protocolVersion: v.literal(PROTOCOL_VERSION),
  type: v.literal('cancel'),
  reason: v.exactOptional(v.picklist(['REQUEST_CANCELLED', 'REQUEST_TIMEOUT'])),
  id: RequestIdSchema,
  connectionId: ConnectionIdSchema,
});
export const REQUEST_TIMEOUT_MS = 10_000;
export const EXTENSION_RESPONSE_MARGIN_MS = 1000;
export const PROVIDER_COMMIT_MARGIN_MS = 1000;
// Application-range WebSocket close code sent by the Gateway Hub when intentionally
// switching active AI agents so the extension can pause the previous owner and reconnect
// rapidly without waiting through the ordinary error backoff.
export const AGENT_SWITCH_CLOSE_CODE = 4001;
export const BridgeChallengeSchema = v.strictObject({
  protocolVersion: v.literal(PROTOCOL_VERSION),
  type: v.literal('challenge'),
  nonce: NonceSchema,
});

// Pairing runs over loopback HTTP on a fixed discovery port. A browser extension
// cannot open a UDP socket, so the Gateway listens instead of the extension
// broadcasting. The extension only *requests* an offer; the Gateway never pushes
// settings, so a local process cannot inject credentials into trusted storage.
export const PAIRING_DISCOVERY_PORT = 17890;
// The rendezvous endpoint answers one GET with a redeemable token, never a secret.
export const PAIRING_DISCOVERY_PATH = '/pairing';
export const PAIRING_TOKEN_TTL_MS = 30_000;
// Raw 8-byte digest, hex encoded. Display formatting is a separate concern so the
// wire value stays canonical.
export const FingerprintSchema = v.pipe(v.string(), v.regex(/^[0-9a-f]{16}$/));
export const PairingAnnouncementSchema = v.strictObject({
  extensionId: ExtensionIdSchema,
});
export type PairingAnnouncement = v.InferOutput<
  typeof PairingAnnouncementSchema
>;
export const PairingAnswerSchema = v.strictObject({
  protocolVersion: v.literal(PROTOCOL_VERSION),
  // Port serving the one-time offer. It is not the bridge port: redemption must
  // work before the bridge can start.
  port: BridgePortSchema,
  token: NonceSchema,
  fingerprint: FingerprintSchema,
  // True when the Gateway was configured for this extension already. When false,
  // the extension has told the Gateway its ID and the Gateway must write it.
  configured: v.boolean(),
});
export type PairingAnswer = v.InferOutput<typeof PairingAnswerSchema>;
export const PairingOfferSchema = v.strictObject({
  settings: BridgeSettingsSchema,
  fingerprint: v.pipe(v.string(), v.regex(/^[0-9a-f]{16}$/)),
});
export type PairingOffer = v.InferOutput<typeof PairingOfferSchema>;
// The fingerprint lets a user compare the panel against the Gateway terminal. It is
// not a substitute for approval: a local process can compute the same value for its
// own secret, which is exactly why the user must still confirm.
export async function pairingFingerprint(
  settings: BridgeSettings,
): Promise<string> {
  const value = v.parse(BridgeSettingsSchema, settings);
  const input = `agent-tabset-pairing:${value.extensionId}:${value.port}:${value.secret}`;
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)),
  );
  return Array.from(digest.slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
// Groups a fingerprint for display only, e.g. "794f 3bb0 ed84 3737".
export function formatFingerprint(fingerprint: string): string {
  return v.parse(FingerprintSchema, fingerprint).replace(/(.{4})(?=.)/g, '$1 ');
}

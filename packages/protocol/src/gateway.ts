import * as v from 'valibot';
import { isGatewayId } from '@agent-tabset/domain';
import type { GatewayId, ConnectionId } from '@agent-tabset/domain';
import { BridgeSettingsSchema } from './bridge.js';
import { ConnectionIdSchema } from './primitives.js';

// Exactly one Gateway may be paired.
export const MAX_GATEWAYS = 1;
export const GatewayIdSchema = v.custom<GatewayId>(isGatewayId);
export const GatewayProfileSchema = v.strictObject({
  id: GatewayIdSchema,
  settings: BridgeSettingsSchema,
});
export type GatewayProfile = v.InferOutput<typeof GatewayProfileSchema>;
export const GatewayStoreSchema = v.pipe(
  v.strictObject({
    version: v.literal(1),
    gateways: v.pipe(v.array(GatewayProfileSchema), v.maxLength(MAX_GATEWAYS)),
  }),
  v.check(
    (store) =>
      new Set(store.gateways.map((item) => item.id)).size ===
        store.gateways.length &&
      new Set(store.gateways.map((item) => item.settings.port)).size ===
        store.gateways.length,
  ),
);

/** Runtime ownership namespace; never replaces the wire HMAC/correlation ID. */
export async function scopedConnectionId(
  gateway: GatewayId,
  wire: ConnectionId,
): Promise<ConnectionId> {
  const input = JSON.stringify([
    'agent-tabset-connection-v1',
    v.parse(GatewayIdSchema, gateway).toLowerCase(),
    v.parse(ConnectionIdSchema, wire).toLowerCase(),
  ]);
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)),
  );
  // UUIDv8 carries a domain-separated 122-bit custom payload.
  const bytes = digest.slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return v.parse(
    ConnectionIdSchema,
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

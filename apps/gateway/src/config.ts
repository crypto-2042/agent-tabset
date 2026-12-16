import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { BridgeSettingsSchema, parse } from '@agent-tabset/protocol';
import type { BridgeSettings } from '@agent-tabset/protocol';

// A fresh Gateway no longer requires `init`: it creates a private config on first
// start and lets pairing learn the extension ID. `init` remains available for a
// custom port, a pinned ID or scripted setups.
export const DEFAULT_GATEWAY_PORT = 17891;

function code(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value: unknown = Reflect.get(error, 'code');
  return typeof value === 'string' ? value : undefined;
}

async function readSettings(path: string): Promise<BridgeSettings> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  // Existing pre-P0 gateway.json files may carry `"transport": "websocket"`.
  // Strip only that redundant literal while continuing to reject native or unknown fields.
  if (
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    Reflect.get(raw, 'transport') === 'websocket'
  ) {
    const cleaned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key !== 'transport') cleaned[key] = value;
    }
    return parse(BridgeSettingsSchema, cleaned);
  }
  return parse(BridgeSettingsSchema, raw);
}

export async function writeBridgeSettings(
  path: string,
  settings: BridgeSettings,
): Promise<void> {
  const validated = parse(BridgeSettingsSchema, settings);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Write then rename so a crash cannot leave a half-written config.
  const temporary = `${path}.tmp-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(temporary, JSON.stringify(validated, null, 2), {
      mode: 0o600,
    });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function loadOrCreateBridgeSettings(
  path: string,
): Promise<BridgeSettings> {
  try {
    return await readSettings(path);
  } catch (error) {
    // Only a missing file is created. A malformed or invalid config still fails
    // closed instead of being replaced with defaults.
    if (code(error) !== 'ENOENT') throw error;
  }
  const settings = parse(BridgeSettingsSchema, {
    port: DEFAULT_GATEWAY_PORT,
    secret: randomBytes(32).toString('hex'),
  });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, JSON.stringify(settings, null, 2), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    // Another process may have created it between the read and the write.
    if (code(error) === 'EEXIST') return readSettings(path);
    throw error;
  }
  console.error(
    `Pairing config created at ${path} (port ${settings.port}, extension learned during pairing).`,
  );
  return settings;
}

// Explicit CLI `rebind` resets the bound extension ID and rotates the shared secret
// while keeping the configured port. A malformed config still fails closed rather than
// being overwritten silently.
export async function resetBridgeSettings(
  path: string,
): Promise<BridgeSettings> {
  let port = DEFAULT_GATEWAY_PORT;
  try {
    const existing = await readSettings(path);
    port = existing.port;
  } catch (error) {
    if (code(error) !== 'ENOENT') throw error;
  }
  const next = parse(BridgeSettingsSchema, {
    port,
    secret: randomBytes(32).toString('hex'),
  });
  await writeBridgeSettings(path, next);
  return next;
}

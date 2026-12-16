import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadOrCreateBridgeSettings,
  resetBridgeSettings,
} from '../src/config.js';

const directories: string[] = [];

async function directory(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'agent-tabset-config-'));
  directories.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((item) => rm(item, { recursive: true, force: true })),
  );
});

describe('gateway config bootstrap', () => {
  it('creates a private pairing config when the file is missing', async () => {
    const path = join(await directory(), 'nested', 'gateway.json');
    const settings = await loadOrCreateBridgeSettings(path);
    expect(settings).toMatchObject({ port: 17891 });
    expect(settings.extensionId).toBeUndefined();
    expect(settings.secret).toMatch(/^[0-9a-f]{64}$/);
    const stored: unknown = JSON.parse(await readFile(path, 'utf8'));
    expect(stored).toEqual(settings);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('keeps an existing config instead of overwriting it', async () => {
    const path = join(await directory(), 'gateway.json');
    const existing = {
      extensionId: 'a'.repeat(32),
      port: 17892,
      secret: 'b'.repeat(64),
    };
    await writeFile(path, JSON.stringify(existing), { mode: 0o600 });
    expect(await loadOrCreateBridgeSettings(path)).toEqual(existing);
  });

  it('fails closed on malformed config instead of replacing it', async () => {
    const path = join(await directory(), 'gateway.json');
    await writeFile(path, '{not json', { mode: 0o600 });
    await expect(loadOrCreateBridgeSettings(path)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('{not json');
  });

  it('strips legacy transport: websocket while rejecting native transport', async () => {
    const path = join(await directory(), 'gateway.json');
    const base = {
      extensionId: 'a'.repeat(32),
      port: 17892,
      secret: 'b'.repeat(64),
    };
    await writeFile(path, JSON.stringify({ ...base, transport: 'websocket' }), {
      mode: 0o600,
    });
    expect(await loadOrCreateBridgeSettings(path)).toEqual(base);
    await writeFile(path, JSON.stringify({ ...base, transport: 'native' }), {
      mode: 0o600,
    });
    await expect(loadOrCreateBridgeSettings(path)).rejects.toThrow();
  });

  it('resets extensionId and rotates secret on rebind while preserving port and failing closed on corruption', async () => {
    const path = join(await directory(), 'gateway.json');
    const original = {
      extensionId: 'a'.repeat(32),
      port: 17899,
      secret: 'b'.repeat(64),
    };
    await writeFile(path, JSON.stringify(original), { mode: 0o600 });
    const reset = await resetBridgeSettings(path);
    expect(reset.port).toBe(17899);
    expect(reset.extensionId).toBeUndefined();
    expect(reset.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(reset.secret).not.toBe(original.secret);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(reset);
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    // Malformed config must still fail closed rather than being overwritten.
    await writeFile(path, '{corrupt', { mode: 0o600 });
    await expect(resetBridgeSettings(path)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('{corrupt');
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatFingerprint,
  pairingFingerprint,
  parse,
  BridgeSettingsSchema,
} from '@agent-tabset/protocol';
import { startPairingResponder } from '../src/transport/pairing-responder.js';
import type { PairingResponder } from '../src/transport/pairing-responder.js';

const extensionId = 'a'.repeat(32);
const other = 'b'.repeat(32);
const directories: string[] = [];
const responders: PairingResponder[] = [];

async function configPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agent-tabset-pairing-'));
  directories.push(directory);
  return join(directory, 'gateway.json');
}
async function start(
  initial: Record<string, unknown>,
  path: string,
): Promise<{ responder: PairingResponder; port: number }> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (!address || typeof address === 'string')
    throw new Error('No discovery port');
  const { port } = address;
  const responder = await startPairingResponder(
    path,
    parse(BridgeSettingsSchema, initial),
    port,
  );
  responders.push(responder);
  return { responder, port };
}
async function announce(port: number, body: unknown) {
  return fetch(`http://127.0.0.1:${port}/pairing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  await Promise.all(responders.splice(0).map((item) => item.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((item) => rm(item, { recursive: true, force: true })),
  );
});

describe('pairing discovery', () => {
  it('serves only the static Playground routes without pairing data', async () => {
    const secret = 'c'.repeat(64);
    const { port } = await start(
      { extensionId, port: 17891, secret },
      await configPath(),
    );
    const root = `http://127.0.0.1:${port}/playground/`;
    for (const path of ['', 'a', 'b', '?products']) {
      const response = await fetch(root + path);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')).toContain(
        "frame-ancestors 'none'",
      );
      const html = await response.text();
      expect(html).toContain('WebMCP Playground');
      expect(html).not.toContain(secret);
    }
    const script = await fetch(root + 'fixture.js');
    expect(script.headers.get('content-type')).toContain('text/javascript');
    expect(await script.text()).toContain('read_order');
    expect((await fetch(root + 'gateway.json')).status).toBe(404);
    expect((await fetch(root, { method: 'POST' })).status).toBe(404);
  });

  it('answers with a redeemable token and never the secret', async () => {
    const path = await configPath();
    const settings = { extensionId, port: 17891, secret: 'c'.repeat(64) };
    const { port } = await start(settings, path);
    const response = await announce(port, { extensionId });
    expect(response.status).toBe(200);
    const text = await response.text();
    // The answer steers the extension to the offer; the secret is not in it.
    expect(text).not.toContain(settings.secret);
    const answer = JSON.parse(text) as {
      token: string;
      configured: boolean;
      port: number;
    };
    expect(answer.configured).toBe(true);
    // The offer is fetched, and carries the settings plus the fingerprint.
    const offer = await fetch(
      `http://127.0.0.1:${answer.port}/pair/${answer.token}`,
    );
    expect(offer.status).toBe(200);
    const body = (await offer.json()) as {
      settings: { secret: string };
      fingerprint: string;
    };
    expect(body.settings.secret).toBe(settings.secret);
    expect(body.fingerprint).toBe(await pairingFingerprint(settings));
    // A token is single-use.
    const reused = await fetch(
      `http://127.0.0.1:${answer.port}/pair/${answer.token}`,
    );
    expect(reused.status).toBe(404);
  });
  it('learns the extension ID when the config omits it and persists it', async () => {
    const path = await configPath();
    const { responder, port } = await start(
      { port: 17891, secret: 'd'.repeat(64) },
      path,
    );
    expect(responder.settings().extensionId).toBeUndefined();
    const response = await announce(port, { extensionId });
    // `configured: false` tells the panel the Gateway adopted its identity now.
    expect(await response.json()).toMatchObject({ configured: false });
    expect(responder.settings().extensionId).toBe(extensionId);
    const stored: unknown = JSON.parse(await readFile(path, 'utf8'));
    expect(stored).toMatchObject({ extensionId });
  });
  it('refuses to be re-pointed at a different extension', async () => {
    const path = await configPath();
    const { responder, port } = await start(
      { extensionId, port: 17891, secret: 'e'.repeat(64) },
      path,
    );
    const response = await announce(port, { extensionId: other });
    expect(response.status).toBe(409);
    // The original identity is untouched.
    expect(responder.settings().extensionId).toBe(extensionId);
  });
  it('rejects a malformed announcement and unknown paths', async () => {
    const path = await configPath();
    const { port } = await start(
      { extensionId, port: 17891, secret: 'f'.repeat(64) },
      path,
    );
    expect((await announce(port, { extensionId: 'short' })).status).toBe(400);
    expect((await announce(port, {})).status).toBe(400);
    expect(
      (await fetch(`http://127.0.0.1:${port}/pair/not-a-token`)).status,
    ).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
  });
  it('issues a fresh token per announcement and invalidates the previous one', async () => {
    const path = await configPath();
    const { port } = await start(
      { extensionId, port: 17891, secret: '1'.repeat(64) },
      path,
    );
    const first = (await (await announce(port, { extensionId })).json()) as {
      token: string;
    };
    const second = (await (await announce(port, { extensionId })).json()) as {
      token: string;
    };
    expect(second.token).not.toBe(first.token);
    expect(
      (await fetch(`http://127.0.0.1:${port}/pair/${first.token}`)).status,
    ).toBe(404);
    expect(
      (await fetch(`http://127.0.0.1:${port}/pair/${second.token}`)).status,
    ).toBe(200);
  });
  it('supports explicit reset to unbind, invalidate tokens, and learn a new extension ID', async () => {
    const path = await configPath();
    const { responder, port } = await start(
      { extensionId, port: 17891, secret: '3'.repeat(64) },
      path,
    );
    const before = (await (await announce(port, { extensionId })).json()) as {
      token: string;
    };
    expect((await announce(port, { extensionId: other })).status).toBe(409);

    const fresh = parse(BridgeSettingsSchema, {
      port: 17891,
      secret: '4'.repeat(64),
    });
    await responder.reset(fresh);
    // Previously issued token is invalidated immediately.
    expect(
      (await fetch(`http://127.0.0.1:${port}/pair/${before.token}`)).status,
    ).toBe(404);
    expect(responder.settings().extensionId).toBeUndefined();

    const waiting = responder.waitForExtensionId();
    const rebound = await announce(port, { extensionId: other });
    expect(rebound.status).toBe(200);
    expect(await rebound.json()).toMatchObject({ configured: false });
    expect((await waiting).extensionId).toBe(other);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      extensionId: other,
      secret: '4'.repeat(64),
    });
  });

  it('formats a fingerprint for display without changing its value', async () => {
    const fingerprint = await pairingFingerprint({
      extensionId,
      port: 17891,
      secret: '2'.repeat(64),
    });
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(formatFingerprint(fingerprint).replaceAll(' ', '')).toBe(
      fingerprint,
    );
    expect(formatFingerprint(fingerprint)).toMatch(/^[0-9a-f]{4} /);
  });

  it('serializes a new pairing behind the live rebind installation', async () => {
    const path = await configPath();
    const original = { extensionId, port: 17891, secret: '8'.repeat(64) };
    await writeFile(path, JSON.stringify(original));
    const { responder, port } = await start(original, path);
    let markInstalling!: () => void;
    let finishInstall!: () => void;
    const installing = new Promise<void>((resolve) => {
      markInstalling = resolve;
    });
    const installed = new Promise<void>((resolve) => {
      finishInstall = resolve;
    });
    const rotation = responder.rebind(async () => {
      markInstalling();
      await installed;
    });
    await installing;
    const announcement = announce(port, { extensionId: other });
    finishInstall();
    const fresh = await rotation;
    expect(fresh.secret).not.toBe(original.secret);
    expect((await announcement).status).toBe(200);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      ...fresh,
      extensionId: other,
    });
    expect(responder.settings()).toEqual({ ...fresh, extensionId: other });
  });
});

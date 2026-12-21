import { servePlayground } from '../playground.js';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  PROTOCOL_VERSION,
  PAIRING_DISCOVERY_PATH,
  PAIRING_DISCOVERY_PORT,
  PAIRING_TOKEN_TTL_MS,
  BridgeSettingsSchema,
  PairingAnnouncementSchema,
  PairingAnswerSchema,
  PairingOfferSchema,
  pairingFingerprint,
  parse,
  safeParse,
} from '@agent-tabset/protocol';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BridgeSettings } from '@agent-tabset/protocol';
import { resetBridgeSettings, writeBridgeSettings } from '../config.js';

// Serves pairing on loopback. A browser extension cannot open a UDP socket, so the
// Gateway listens on a fixed discovery port and the extension requests an offer.
// Credentials are never pushed: the extension only ever fetches them, which is what
// keeps a local process from writing itself into trusted extension storage.
export interface PairingResponder {
  close(): Promise<void>;
  // The settings in force, which may have gained an extension ID at runtime.
  settings(): BridgeSettings;
  // Replaces in-memory settings (used by explicit CLI `rebind`) and invalidates any
  // previously issued one-time token or pending bind waiters.
  reset(next: BridgeSettings): Promise<void>;
  rebind(
    install: (next: BridgeSettings) => Promise<void>,
  ): Promise<BridgeSettings>;
  // Resolves immediately when an extension ID is bound (or rejects if closed/reset/timed out).
  waitForExtensionId(timeoutMs?: number): Promise<BridgeSettings>;
}

function loopback(request: IncomingMessage): boolean {
  const remote = request.socket.remoteAddress;
  return remote === '127.0.0.1' || remote === '::ffff:127.0.0.1';
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    response.writeHead(status);
    response.end();
    return;
  }
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}

function tokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function startPairingResponder(
  configPath: string,
  initial: BridgeSettings,
  discoveryPort = PAIRING_DISCOVERY_PORT,
): Promise<PairingResponder> {
  // The extension ID may be unknown until an extension announces itself, so the
  // effective settings are mutable and persisted when it is learned.
  let settings: BridgeSettings = initial;
  let token: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let bindingQueue: Promise<void> = Promise.resolve();
  const waiters = new Set<{
    resolve: (bound: BridgeSettings) => void;
    reject: (error: Error) => void;
    deadline?: ReturnType<typeof setTimeout>;
  }>();

  const clearToken = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    token = undefined;
  };

  const notifyBound = (bound: BridgeSettings): void => {
    for (const waiter of waiters) {
      if (waiter.deadline) clearTimeout(waiter.deadline);
      waiter.resolve(bound);
    }
    waiters.clear();
  };

  const rejectWaiters = (reason: string): void => {
    for (const waiter of waiters) {
      if (waiter.deadline) clearTimeout(waiter.deadline);
      waiter.reject(new Error(reason));
    }
    waiters.clear();
  };

  const replaceSettings = (next: BridgeSettings): void => {
    clearToken();
    settings = next;
    rejectWaiters('Pairing responder reset.');
  };

  const server = createServer((request, response) => {
    if (!loopback(request)) {
      send(response, 403);
      return;
    }
    if (servePlayground(request, response, discoveryPort)) return;
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      send(response, 400);
      return;
    }
    // Step 1: the extension announces its ID and asks to pair. This is the only
    // request that may carry an ID, and it grants nothing on its own.
    if (request.method === 'POST' && url.pathname === PAIRING_DISCOVERY_PATH) {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let oversized = false;
      request.on('error', () => {
        if (!response.writableEnded) send(response, 400);
      });
      request.on('data', (chunk: Buffer) => {
        if (oversized) return;
        totalBytes += chunk.length;
        if (totalBytes > 4096) {
          oversized = true;
          chunks.length = 0;
          send(response, 413);
          request.resume();
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => {
        if (oversized || response.writableEnded) return;
        const handlePost = async () => {
          try {
            let announcement: unknown;
            try {
              announcement = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              send(response, 400);
              return;
            }
            const parsed = safeParse(PairingAnnouncementSchema, announcement);
            if (!parsed.success) {
              send(response, 400);
              return;
            }
            const extensionId = parsed.output.extensionId;
            // A config that already names a different extension is never re-pointed by
            // an unauthenticated browser request; the user must run `agent-tabset rebind`.
            if (settings.extensionId && settings.extensionId !== extensionId) {
              send(response, 409, { code: 'GATEWAY_EXTENSION_MISMATCH' });
              return;
            }
            let configured = true;
            if (!settings.extensionId) {
              const candidate = parse(BridgeSettingsSchema, {
                ...settings,
                extensionId,
              });
              try {
                await writeBridgeSettings(configPath, candidate);
              } catch {
                send(response, 500, { code: 'GATEWAY_CONFIG_UNWRITABLE' });
                return;
              }
              settings = candidate;
              configured = false;
              notifyBound(settings);
            }
            clearToken();
            token = randomBytes(32).toString('hex');
            const value = token;
            timer = setTimeout(() => {
              if (token === value) clearToken();
            }, PAIRING_TOKEN_TTL_MS);
            timer.unref();
            send(
              response,
              200,
              parse(PairingAnswerSchema, {
                protocolVersion: PROTOCOL_VERSION,
                // The discovery port also serves the one-time offer, so redemption
                // never depends on the bridge port being reachable yet.
                port: discoveryPort,
                token: value,
                fingerprint: await pairingFingerprint(settings),
                configured,
              }),
            );
          } catch {
            if (!response.writableEnded) send(response, 500);
          }
        };
        bindingQueue = bindingQueue.then(handlePost, handlePost);
      });
      return;
    }
    // Step 2: redeem the one-time token. A token is valid once, and the offer is
    // the only response that carries the secret.
    if (
      request.method === 'GET' &&
      token &&
      url.pathname.startsWith('/pair/') &&
      tokenEquals(url.pathname.slice('/pair/'.length), token)
    ) {
      clearToken();
      const snapshot = settings;
      void (async () => {
        try {
          send(
            response,
            200,
            parse(PairingOfferSchema, {
              settings: snapshot,
              fingerprint: await pairingFingerprint(snapshot),
            }),
          );
        } catch {
          if (!response.writableEnded) send(response, 500);
        }
      })();
      return;
    }
    send(response, 404);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(discoveryPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      server.on('error', () => {});
      resolve();
    });
  });

  return {
    settings: () => settings,
    reset: (next: BridgeSettings) => {
      const validated = parse(BridgeSettingsSchema, next);
      const task = bindingQueue.then(() => replaceSettings(validated));
      bindingQueue = task.catch(() => {});
      return task;
    },
    rebind: (install) => {
      const task = bindingQueue.then(async () => {
        const next = await resetBridgeSettings(configPath);
        replaceSettings(next);
        await install(next);
        return next;
      });
      bindingQueue = task.then(
        () => {},
        () => {},
      );
      return task;
    },
    waitForExtensionId: (timeoutMs?: number) => {
      if (settings.extensionId) return Promise.resolve(settings);
      return new Promise<BridgeSettings>((resolve, reject) => {
        const entry: {
          resolve: (bound: BridgeSettings) => void;
          reject: (error: Error) => void;
          deadline?: ReturnType<typeof setTimeout>;
        } = { resolve, reject };
        if (timeoutMs !== undefined) {
          const deadline = setTimeout(() => {
            waiters.delete(entry);
            reject(
              new Error(
                'No extension announced itself. Open Settings and click "Connect local Gateway", or re-run init with an extension ID.',
              ),
            );
          }, timeoutMs);
          deadline.unref();
          entry.deadline = deadline;
        }
        waiters.add(entry);
      });
    },
    close: async () => {
      clearToken();
      rejectWaiters('Pairing responder closed.');
      server.closeIdleConnections();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

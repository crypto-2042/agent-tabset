import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  link,
  mkdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ConnectionId } from '@agent-tabset/protocol';
import {
  computeGatewayBuildId,
  GATEWAY_VERSION,
  compareVersions,
} from '../version.js';
import { readDescriptor, hubDescriptorPath, hubLockPath } from './hub-files.js';
import { parseHubLock, writeHubMessage } from './hub-protocol.js';
import type { HubDescriptor } from './hub-protocol.js';
import { connectAndAuth, tryConnectExisting } from './hub-socket.js';
import type { AuthenticatedSocket } from './hub-socket.js';

const LOCK_STALE_MS = 10_000;
const LOCK_FRESH_GRACE_MS = 1_000;
const UPGRADE_TIMEOUT_MS = 5_000;
const SPAWN_TIMEOUT_MS = 5_000;
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value: unknown = Reflect.get(error, 'code');
  return typeof value === 'string' ? value : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveDone) => setTimeout(resolveDone, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

async function isLockStale(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    // Never treat a newly created lock as stale while its owner may still be writing.
    if (Date.now() - info.mtimeMs < LOCK_FRESH_GRACE_MS) return false;
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    const lock = parseHubLock(raw);
    if (!lock) return true;
    if (Date.now() - lock.createdAt > LOCK_STALE_MS) return true;
    return !isPidAlive(lock.pid);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    return true;
  }
}

async function tryAcquireLock(lockPath: string): Promise<boolean> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
  const temp = `${lockPath}.tmp-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(temp, payload, { mode: 0o600 });
    await link(temp, lockPath);
    return true;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    // Fallback for filesystems that do not support hard links.
    if (errorCode(error) === 'EPERM' || errorCode(error) === 'ENOSYS') {
      try {
        await writeFile(lockPath, payload, { mode: 0o600, flag: 'wx' });
        return true;
      } catch (wxError) {
        if (errorCode(wxError) === 'EEXIST') return false;
        throw wxError;
      }
    }
    throw error;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

async function requestHubDrainUpgrade(
  descriptor: HubDescriptor,
): Promise<'upgraded' | 'busy' | 'gone' | 'reuse'> {
  let admin: AuthenticatedSocket;
  try {
    admin = await connectAndAuth(
      descriptor,
      { role: 'admin', clientVersion: GATEWAY_VERSION },
      true,
    )
      .catch(() => connectAndAuth(descriptor, { role: 'admin' }, true))
      .catch(() => connectAndAuth(descriptor, { role: 'admin' }));
  } catch {
    return 'gone';
  }
  try {
    if (
      admin.status &&
      compareVersions(admin.status.gatewayVersion, GATEWAY_VERSION) >= 0
    )
      return 'reuse';
    return await new Promise<'upgraded' | 'busy' | 'gone'>((resolveResult) => {
      const timer = setTimeout(() => {
        resolveResult('busy');
      }, UPGRADE_TIMEOUT_MS);
      timer.unref();
      admin.onMessage((message) => {
        if (message.type === 'upgrade_ok') {
          clearTimeout(timer);
          resolveResult('upgraded');
        } else if (message.type === 'upgrade_error') {
          clearTimeout(timer);
          resolveResult(message.code === 'RESOURCE_LIMIT' ? 'busy' : 'gone');
        }
      });
      admin.onClose(() => {
        clearTimeout(timer);
        resolveResult('gone');
      });
      if (
        !writeHubMessage(admin.socket, {
          type: 'upgrade',
          ...(admin.callScopes ? { startup: true } : {}),
        })
      ) {
        clearTimeout(timer);
        resolveResult('gone');
      }
    });
  } finally {
    admin.socket.destroy();
  }
}

async function resolveDiskBuildId(
  cliPath: string,
  explicitBuildId?: string,
): Promise<string | undefined> {
  if (explicitBuildId) return explicitBuildId;
  if (!cliPath) return undefined;
  try {
    return await computeGatewayBuildId(cliPath);
  } catch {
    return undefined;
  }
}

export async function acquireAndSpawnHub(
  canonicalConfig: string,
  connectionId: ConnectionId,
  cliPath: string,
  options: {
    expectedBuildId?: string;
    skipUpgrade?: boolean;
    onNotice?: (message: string) => void;
  } = {},
): Promise<AuthenticatedSocket> {
  const lockPath = hubLockPath(canonicalConfig);
  const expectedBuildId = options.skipUpgrade
    ? undefined
    : await resolveDiskBuildId(cliPath, options.expectedBuildId);
  const notice =
    options.onNotice ?? ((message: string) => console.error(message));
  let upgradeAttempted = false;
  const deadline = Date.now() + SPAWN_TIMEOUT_MS + UPGRADE_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const probed = await readDescriptor(hubDescriptorPath(canonicalConfig));
    const needsUpgrade =
      probed?.configPath === canonicalConfig &&
      expectedBuildId !== undefined &&
      probed.buildId !== expectedBuildId &&
      !upgradeAttempted;

    if (!needsUpgrade) {
      const existing = await tryConnectExisting(canonicalConfig, {
        role: 'session',
        connectionId,
      });
      if (existing) return existing;
    }

    const acquired = await tryAcquireLock(lockPath);
    if (!acquired) {
      if (await isLockStale(lockPath)) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      await sleep(50);
      continue;
    }

    try {
      const currentDescriptor = await readDescriptor(
        hubDescriptorPath(canonicalConfig),
      );
      if (currentDescriptor?.configPath === canonicalConfig) {
        const upToDate =
          !expectedBuildId ||
          currentDescriptor.buildId === expectedBuildId ||
          upgradeAttempted;
        if (upToDate) {
          const raced = await tryConnectExisting(canonicalConfig, {
            role: 'session',
            connectionId,
          });
          if (raced) return raced;
        } else {
          upgradeAttempted = true;
          const outcome = await requestHubDrainUpgrade(currentDescriptor);
          if (outcome === 'reuse') continue;
          if (outcome === 'busy') {
            notice(
              'Skipped Gateway Hub hot-upgrade while another agent call is in flight; will retry on next launch.',
            );
            const fallback = await tryConnectExisting(canonicalConfig, {
              role: 'session',
              connectionId,
            });
            if (fallback) return fallback;
          } else if (outcome === 'upgraded') {
            notice(
              `Upgraded local AgentTabset Gateway Hub to v${GATEWAY_VERSION}.`,
            );
          }
        }
      }

      // Clear any stale descriptor before spawning so we only connect to the new Hub.
      await unlink(hubDescriptorPath(canonicalConfig)).catch(() => {});

      const child = spawn(process.execPath, [cliPath, '--hub'], {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          AGENT_TABSET_CONFIG: canonicalConfig,
        },
      });
      let exited = false;
      let exitError: Error | undefined;
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        exited = true;
        exitError = new Error(
          `Gateway Hub exited during startup (${signal ?? code ?? 'unknown'}).`,
        );
      };
      const onError = (error: Error) => {
        exited = true;
        exitError = error;
      };
      child.once('exit', onExit);
      child.once('error', onError);

      const spawnDeadline = Date.now() + SPAWN_TIMEOUT_MS;
      while (Date.now() < spawnDeadline) {
        if (exited) {
          const winner = await tryConnectExisting(canonicalConfig, {
            role: 'session',
            connectionId,
          });
          if (winner) return winner;
          throw exitError ?? new Error('Gateway Hub failed to start.');
        }
        const connected = await tryConnectExisting(canonicalConfig, {
          role: 'session',
          connectionId,
        });
        if (connected) {
          child.off('exit', onExit);
          child.off('error', onError);
          child.unref();
          return connected;
        }
        await sleep(40);
      }
      child.off('exit', onExit);
      child.off('error', onError);
      try {
        child.kill();
      } catch {
        // Ignore if already exited.
      }
      throw new Error('Timed out waiting for Gateway Hub to start.');
    } finally {
      await unlink(lockPath).catch(() => {});
    }
  }
  throw new Error('Could not connect to Gateway Hub.');
}

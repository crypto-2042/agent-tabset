import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseHubDescriptor } from './hub-protocol.js';
import type { HubDescriptor } from './hub-protocol.js';

export function hubDescriptorPath(configPath: string): string {
  return `${resolve(configPath)}.hub.json`;
}

export function hubLockPath(configPath: string): string {
  return `${resolve(configPath)}.hub.lock`;
}

export async function readDescriptor(
  path: string,
): Promise<HubDescriptor | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parseHubDescriptor(raw);
  } catch {
    return undefined;
  }
}

export async function writeDescriptor(
  path: string,
  descriptor: HubDescriptor,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(temp, JSON.stringify(descriptor, null, 2), { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export async function removeOwnDescriptor(
  path: string,
  token: string,
): Promise<void> {
  try {
    const existing = await readDescriptor(path);
    if (existing?.token === token) await unlink(path);
  } catch {
    // Missing, unreadable, or replaced by a newer Hub.
  }
}

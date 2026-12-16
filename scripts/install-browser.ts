import { access, mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import {
  browserBaselines,
  browserDirectory,
  browserExecutable,
  browserOverride,
  browserPlatform,
} from './browser-baselines.ts';

for (const profile of ['adapter', 'native'] as const) {
  const { version, major } = browserBaselines[profile];
  const executable = browserExecutable(profile);
  try {
    await access(executable);
  } catch {
    if (browserOverride(profile))
      throw new Error(`The ${profile} browser executable does not exist.`);
    const directory = browserDirectory(profile);
    const platform = browserPlatform();
    await mkdir(directory, { recursive: true });
    const response = await fetch(
      `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-${platform}.zip`,
    );
    if (!response.ok)
      throw new Error(`Could not download the pinned ${profile} Chrome build.`);
    const archive = join(directory, 'chrome.zip');
    await writeFile(archive, new Uint8Array(await response.arrayBuffer()));
    await promisify(execFile)('unzip', ['-q', '-o', archive, '-d', directory]);
  }
  const { stdout } = await promisify(execFile)(executable, ['--version'], {
    timeout: 10000,
  });
  if (!new RegExp(`\\b${major}\\.`).test(stdout))
    throw new Error(
      `The ${profile} matrix requires Chrome ${major}; received ${stdout.trim()}.`,
    );
  await mkdir('.cache/chrome', { recursive: true });
  await writeFile(`.cache/chrome/${profile}-path.txt`, executable);
  // Preserve the native demo path used by existing local setup instructions.
  if (profile === 'native')
    await writeFile('.cache/chrome/path.txt', executable);
  console.error(`${profile}: ${stdout.trim()}`);
}

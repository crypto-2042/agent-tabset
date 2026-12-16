import { join, resolve } from 'node:path';

const nativeBuilds = [
  { version: '150.0.7871.124', major: 150 },
  { version: '155.0.8054.0', major: 155 },
  { version: '159.0.8154.59', major: 159 },
  { version: '160.0.8195.19', major: 160 },
];
const native = nativeBuilds.find(
  (build) =>
    String(build.major) === (process.env['AGENT_TABSET_NATIVE_MAJOR'] ?? '155'),
);
if (!native)
  throw new Error('Expected a native Chrome baseline of 150, 155, 159 or 160.');
export const browserBaselines = {
  adapter: { version: '140.0.7339.207', major: 140 },
  native,
} as const;
export type BrowserProfile = keyof typeof browserBaselines;
export function browserPlatform(): string {
  if (process.platform === 'darwin')
    return process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  if (process.platform === 'linux' && process.arch === 'x64') return 'linux64';
  throw new Error(
    'Provide external browser paths with AGENT_TABSET_CHROME_ADAPTER and AGENT_TABSET_CHROME_NATIVE on this platform.',
  );
}
export function browserOverride(profile: BrowserProfile): string | undefined {
  return profile === 'adapter'
    ? process.env['AGENT_TABSET_CHROME_ADAPTER']
    : (process.env['AGENT_TABSET_CHROME_NATIVE'] ??
        process.env['AGENT_TABSET_CHROME']);
}
export function browserDirectory(profile: BrowserProfile): string {
  return resolve(
    '.cache/chrome',
    browserBaselines[profile].version,
    browserPlatform(),
  );
}
export function browserExecutable(profile: BrowserProfile): string {
  const override = browserOverride(profile);
  if (override) return resolve(override);
  const platform = browserPlatform();
  return platform === 'linux64'
    ? join(browserDirectory(profile), 'chrome-linux64/chrome')
    : join(
        browserDirectory(profile),
        `chrome-${platform}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
      );
}

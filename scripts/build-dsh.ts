import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'rolldown';

export async function packDsh(plugin: string, version: string) {
  const source = resolve('plugins/dsh-agent-tabset');
  const stage = mkdtempSync(join(tmpdir(), 'agent-tabset-dsh-'));
  const output = resolve('dist', `agent-tabset-dsh-v${version}.tgz`);
  try {
    mkdirSync('dist', { recursive: true });
    for (const dir of ['locale', 'runtime', 'playground'])
      mkdirSync(join(stage, dir));
    for (const file of ['cordis.patch.yml', 'locale/en.json', 'locale/zh.json'])
      copyFileSync(join(source, file), join(stage, file));
    for (const file of [
      'runtime/gateway.js',
      'playground/index.html',
      'playground/fixture.js',
      'THIRD-PARTY-NOTICES.txt',
    ])
      copyFileSync(join(plugin, file), join(stage, file));
    copyFileSync(
      join(plugin, 'skills/agent-tabset/SKILL.md'),
      join(stage, 'SKILL.md'),
    );
    copyFileSync('apps/extension/public/logo.svg', join(stage, 'icon.svg'));
    const manifest = {
      name: 'dsh-agent-tabset',
      version,
      description: 'Connect DeepSeek Harness to AgentTabset in Chrome.',
      type: 'module',
      main: './index.js',
      exports: {
        '.': './index.js',
        './package.json': './package.json',
        './locale/*.json': './locale/*.json',
      },
      icon: './icon.svg',
      engines: { dsh: '>=0.3.0-rc.3 <0.4.0', node: '>=24 <26' },
      dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
    };
    writeFileSync(
      join(stage, 'package.json'),
      JSON.stringify(manifest, null, 2) + '\n',
    );
    await build({
      input: join(source, 'index.ts'),
      platform: 'node',
      output: { file: join(stage, 'index.js'), format: 'esm' },
    });
    execFileSync('pnpm', ['pack'], {
      cwd: stage,
      stdio: 'inherit',
    });
    copyFileSync(join(stage, `${manifest.name}-${version}.tgz`), output);
    console.log('DSH bundle:', output);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

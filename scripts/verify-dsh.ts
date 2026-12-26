import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as DshPlugin from '../plugins/dsh-agent-tabset/index.ts';
import { JsonObjectSchema, parse } from '../packages/protocol/dist/index.js';

function isDshPlugin(
  value: unknown,
): value is Pick<typeof DshPlugin, 'apply' | 'inject'> {
  return (
    !!value &&
    typeof value === 'object' &&
    'apply' in value &&
    typeof value.apply === 'function' &&
    'inject' in value &&
    Array.isArray(value.inject)
  );
}

// Exercise the packed entry point, not the source tree or a developer's DSH profile.
export async function verifyDsh(plugin: string, version: string) {
  const archive = resolve('dist', `agent-tabset-dsh-v${version}.tgz`);
  const temp = mkdtempSync(join(tmpdir(), 'agent-tabset-dsh-check-'));
  try {
    const shared = [
      'runtime/gateway.js',
      'playground/fixture.js',
      'playground/index.html',
      'THIRD-PARTY-NOTICES.txt',
    ];
    const expected = [
      ...shared,
      'index.js',
      'cordis.patch.yml',
      'package.json',
      'SKILL.md',
      'icon.svg',
      'locale/en.json',
      'locale/zh.json',
    ];
    const entries = execFileSync('tar', ['-tzf', archive], {
      encoding: 'utf8',
    });
    assert.deepEqual(
      entries.trim().split(/\r?\n/).sort(),
      expected.map((file) => 'package/' + file).sort(),
    );
    execFileSync('tar', ['-xzf', archive, '-C', temp]);
    const dir = realpathSync(join(temp, 'package'));
    const read = (file: string) => readFileSync(join(dir, file));
    for (const file of shared)
      assert.deepEqual(read(file), readFileSync(join(plugin, file)));
    assert.deepEqual(
      read('SKILL.md'),
      readFileSync(join(plugin, 'skills/agent-tabset/SKILL.md')),
    );
    const manifest = parse(
      JsonObjectSchema,
      JSON.parse(read('package.json').toString()),
    );
    assert.equal(manifest['version'], version);
    assert.equal(manifest['name'], 'dsh-agent-tabset');
    assert.equal(manifest['main'], './index.js');
    assert.deepEqual(manifest['dsh'], {
      manifestVersion: 1,
      bundle: { patch: './cordis.patch.yml' },
    });
    assert.match(
      read('cordis.patch.yml').toString(),
      /name: dsh-agent-tabset\s*$/,
    );
    const loaded: unknown = await import(
      pathToFileURL(join(dir, 'index.js')).href
    );
    assert(isDshPlugin(loaded));
    assert.deepEqual(loaded.inject, ['mcpManager', 'skills']);
    const servers: unknown[] = [];
    const skills: unknown[] = [];
    loaded.apply({
      mcpManager: {
        register(name: string, entry: unknown) {
          servers.push([name, entry]);
        },
      },
      skills: {
        register(skill: unknown) {
          skills.push(skill);
        },
      },
    });
    assert.deepEqual(servers, [
      [
        'agent-tabset',
        {
          transport: 'stdio',
          command: process.execPath,
          args: [join(dir, 'runtime/gateway.js')],
        },
      ],
    ]);
    assert.equal(skills.length, 1);
    const skill = parse(JsonObjectSchema, skills[0]);
    assert.equal(skill['name'], 'agent-tabset');
    assert.equal(skill['source'], 'runtime');
    assert(typeof skill['content'] === 'string');
    assert.match(skill['content'], /mcp__agent-tabset__/);
    assert.match(skill['content'], /browser_task_create/);
    console.log('DSH bundle OK, managed stdio server and runtime skill');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

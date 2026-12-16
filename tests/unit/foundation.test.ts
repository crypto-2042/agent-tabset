import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
}

describe('foundation boundaries', () => {
  it.each(['domain', 'protocol'])(
    '%s starts without platform dependencies',
    (name) => {
      const manifest = readJson(`../../packages/${name}/package.json`);
      expect(manifest).toMatchObject({
        name: `@agent-tabset/${name}`,
        type: 'module',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
        },
      });
      if (name === 'domain') {
        expect(manifest).not.toHaveProperty('dependencies');
      } else {
        expect(manifest).toHaveProperty('dependencies', {
          '@agent-tabset/domain': 'workspace:*',
          valibot: '1.5.0',
          '@valibot/to-json-schema': '1.8.0',
        });
      }
    },
  );

  it('keeps shared compilation free of ambient platform globals', () => {
    expect(readJson('../../tsconfig.base.json')).toMatchObject({
      compilerOptions: {
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        skipLibCheck: false,
        types: [],
        lib: ['ES2023'],
      },
    });
  });

  it('reserves stdout when displaying gateway help', () => {
    const result = spawnSync(
      process.execPath,
      ['apps/gateway/dist/cli.js', '--help'],
      {
        cwd: new URL('../../', import.meta.url),
        encoding: 'utf8',
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('MCP stdio gateway');
  });
});

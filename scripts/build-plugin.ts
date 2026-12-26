import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { build } from 'rolldown';
import { packDsh } from './build-dsh.ts';
import { GATEWAY_VERSION as version } from '../apps/gateway/src/version.ts';

const root = resolve('.');
const name = 'agent-tabset';
const plugin = join(root, 'plugins', name);
function write(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

const manifest = {
  name,
  version,
  description:
    'Use task-owned Chrome tabs with native WebMCP and installed adapters.',
};
const gateway = join(plugin, 'runtime');
write(join(plugin, 'package.json'), {
  name,
  private: true,
  type: 'module',
  version,
});
const { output } = await build({
  input: 'apps/gateway/dist/cli.js',
  platform: 'node',
  output: { file: join(gateway, 'gateway.js'), format: 'esm', minify: true },
});
mkdirSync(join(plugin, 'playground'), { recursive: true });
for (const file of ['index.html', 'fixture.js']) {
  copyFileSync(
    join('apps/gateway/playground', file),
    join(plugin, 'playground', file),
  );
}
const notices = new Set<string>();
for (const chunk of output) {
  if (chunk.type !== 'chunk') continue;
  for (const file of chunk.moduleIds) {
    if (!file.includes('/node_modules/')) continue;
    let dir = dirname(file);
    while (dir.includes('/node_modules/')) {
      const license = ['LICENSE', 'LICENSE.md', 'LICENSE.txt']
        .map((f) => join(dir, f))
        .find(existsSync);
      if (license) {
        notices.add(readFileSync(license, 'utf8'));
        break;
      }
      dir = dirname(dir);
    }
    if (!dir.includes('/node_modules/'))
      throw new Error('Missing dependency license for ' + file);
  }
}
writeFileSync(
  join(plugin, 'THIRD-PARTY-NOTICES.txt'),
  [...notices].sort().join('\n\n'),
);
for (const client of ['claude', 'codebuddy', 'codex']) {
  const folder = '.' + client + '-plugin';
  const config = client + '-mcp.json';
  write(join(plugin, folder, 'plugin.json'), {
    ...manifest,
    mcpServers: './' + config,
    ...(client === 'codex'
      ? { skills: './skills/', requires_local_executor: true }
      : {}),
  });
  const prefix =
    client === 'codex' ? '.' : '${' + client.toUpperCase() + '_PLUGIN_ROOT}';
  write(join(plugin, config), {
    mcpServers: {
      [name]: {
        command: 'node',
        ...(client === 'codex' ? { cwd: '.' } : {}),
        args: [prefix + '/runtime/gateway.js'],
        ...(client === 'codebuddy'
          ? { env: { AGENT_TABSET_CLIENT: 'codebuddy' } }
          : {}),
      },
    },
  });
  const path = './plugins/' + name;
  write(
    join(
      root,
      client === 'codex' ? '.agents/plugins' : folder,
      'marketplace.json',
    ),
    {
      name,
      owner: { name: 'AgentTabset' },
      plugins: [
        {
          ...manifest,
          source: client === 'codex' ? { source: 'local', path } : path,
        },
      ],
    },
  );
}

await packDsh(plugin, version);

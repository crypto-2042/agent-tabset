import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const name = 'dsh-agent-tabset';
export const inject = ['mcpManager', 'skills'];

interface DshContext {
  mcpManager: {
    register(
      serverName: string,
      entry: {
        transport: 'stdio';
        command: string;
        args: string[];
        env?: Record<string, string>;
      },
    ): void;
  };
  skills: {
    register(skill: {
      name: string;
      description: string;
      content: string;
      source: 'runtime';
      provider: string;
    }): void;
  };
}

export function apply(ctx: DshContext) {
  const markdown = readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8');
  const skill =
    /^---\r?\nname: agent-tabset\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(
      markdown,
    );
  if (!skill?.[1]) throw new Error('Invalid AgentTabset skill metadata');

  // DSH scopes both registrations to this plugin and rejects duplicate server names.
  ctx.mcpManager.register('agent-tabset', {
    transport: 'stdio',
    command: process.execPath,
    args: [fileURLToPath(new URL('./runtime/gateway.js', import.meta.url))],
    ...(process.versions['electron']
      ? { env: { ELECTRON_RUN_AS_NODE: '1' } }
      : {}),
  });
  ctx.skills.register({
    name: 'agent-tabset',
    description: skill[1],
    source: 'runtime',
    provider: name,
    content:
      'In DSH, prefix each browser_* tool name below with mcp__agent-tabset__.\n\n' +
      markdown.slice(skill[0].length).trim(),
  });
}

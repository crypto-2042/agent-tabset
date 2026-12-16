import { execFileSync } from 'node:child_process';

const [origin, extra] = process.argv.slice(2);
if (extra !== undefined) {
  process.stderr.write(
    'Usage: pnpm build:extension:dev-market [http://127.0.0.1:<port> | https://<origin>]\n',
  );
  process.exitCode = 1;
} else {
  execFileSync('pnpm', ['prepare:shared'], { stdio: 'inherit' });
  execFileSync('pnpm', ['--filter', '@agent-tabset/extension', 'build'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      ...(origin === undefined ? {} : { AGENT_TABSET_OFFER_ORIGINS: origin }),
    },
  });
}

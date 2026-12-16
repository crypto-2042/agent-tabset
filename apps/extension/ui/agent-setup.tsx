import { t } from './i18n.js';
import { useState } from 'preact/hooks';

const agents = ['Codex', 'Claude Code', 'CodeBuddy Code'] as const;
const commands = {
  Codex: [
    'codex plugin marketplace add crypto-2042/agent-tabset',
    'codex plugin add agent-tabset@agent-tabset',
  ],
  'Claude Code': [
    'claude plugin marketplace add crypto-2042/agent-tabset',
    'claude plugin install agent-tabset@agent-tabset',
  ],
  'CodeBuddy Code': [
    'codebuddy plugin marketplace add ./',
    'codebuddy plugin install agent-tabset@agent-tabset',
  ],
};

export function AgentSetup({ paired }: { paired: boolean }) {
  const [agent, setAgent] = useState<keyof typeof commands>('Codex');
  const [copied, setCopied] = useState('');
  const prompt =
    'Check browser_status, then use AgentTabset to open https://example.com in a new task. Report the page title and finish the task.';
  return (
    <div class="agent-setup">
      {!paired && (
        <>
          <h3>{t('Connect your AI assistant')}</h3>
          <div class="action-row">
            {agents.map((name) => (
              <button
                key={name}
                aria-pressed={agent === name}
                class={agent === name ? 'primary' : 'ghost'}
                onClick={() => setAgent(name)}
              >
                {name}
              </button>
            ))}
          </div>
          <p>
            {t('Install Node.js 24 or 25 and Git.')}{' '}
            {agent === 'CodeBuddy Code'
              ? t('Clone the repository and open its root in your terminal.')
              : t('Run these commands in your terminal.')}
          </p>
          {commands[agent].map((command) => (
            <p key={command}>
              <code>{command}</code>
            </p>
          ))}
          <p>
            {t('Start a new conversation and ask')} {agent} {t('to run')}{' '}
            <code>browser_status</code>
            {t(
              '. Click Connect local Gateway below and allow access to 127.0.0.1.',
            )}
          </p>
        </>
      )}
      {paired && (
        <>
          <h3>{t('Try your first task')}</h3>
          <p>{prompt}</p>
          <button
            class="ghost"
            onClick={() => {
              void navigator.clipboard.writeText(prompt).then(
                () => setCopied(t('Copied')),
                () =>
                  setCopied(t('Select the prompt above to copy it manually.')),
              );
            }}
          >
            {t('Copy prompt')}
          </button>
          <small aria-live="polite">{copied}</small>
        </>
      )}
    </div>
  );
}

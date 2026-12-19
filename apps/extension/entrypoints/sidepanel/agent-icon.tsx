import { t } from '../../ui/i18n.js';
import type { ComponentChildren } from 'preact';
import { inferClientType } from '@agent-tabset/protocol';
import type {
  ClientIdentity,
  ClientType,
  TaskDto,
} from '@agent-tabset/protocol';

export type AgentKind =
  | 'claude'
  | 'codex'
  | 'dsh'
  | 'cursor'
  | 'gemini'
  | 'antigravity'
  | 'windsurf'
  | 'copilot'
  | 'cline'
  | 'roo-code'
  | 'zed'
  | 'opencode'
  | 'codebuddy'
  | 'workbuddy'
  | 'zcode'
  | 'qoder'
  | 'aider'
  | 'amp'
  | 'kiro'
  | 'trae'
  | 'qwen'
  | 'augment'
  | 'jetbrains'
  | 'continue'
  | 'goose'
  | 'warp'
  | 'manus'
  | 'openclaw'
  | 'unknown';

const TYPE_TO_KIND: Record<ClientType, AgentKind> = {
  'claude-code': 'claude',
  codex: 'codex',
  dsh: 'dsh',
  cursor: 'cursor',
  gemini: 'gemini',
  antigravity: 'antigravity',
  windsurf: 'windsurf',
  copilot: 'copilot',
  cline: 'cline',
  'roo-code': 'roo-code',
  zed: 'zed',
  opencode: 'opencode',
  codebuddy: 'codebuddy',
  workbuddy: 'workbuddy',
  zcode: 'zcode',
  qoder: 'qoder',
  aider: 'aider',
  amp: 'amp',
  kiro: 'kiro',
  trae: 'trae',
  qwen: 'qwen',
  augment: 'augment',
  jetbrains: 'jetbrains',
  continue: 'continue',
  goose: 'goose',
  warp: 'warp',
  manus: 'manus',
  openclaw: 'openclaw',
  unknown: 'unknown',
};

const LABELS: Record<Exclude<AgentKind, 'unknown'>, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  dsh: 'DSH',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
  windsurf: 'Windsurf',
  copilot: 'GitHub Copilot',
  cline: 'Cline',
  'roo-code': 'Roo Code',
  zed: 'Zed',
  opencode: 'OpenCode',
  codebuddy: 'CodeBuddy',
  workbuddy: 'WorkBuddy',
  zcode: 'ZCode',
  qoder: 'Qoder',
  aider: 'Aider',
  amp: 'Amp',
  kiro: 'Kiro',
  trae: 'Trae',
  qwen: 'Qwen Code',
  augment: 'Augment',
  jetbrains: 'JetBrains AI',
  continue: 'Continue',
  goose: 'Goose',
  warp: 'Warp',
  manus: 'Manus',
  openclaw: 'OpenClaw',
};

export function agentKindFromClient(client: ClientIdentity): AgentKind {
  if (client.type !== 'unknown') return TYPE_TO_KIND[client.type];
  return TYPE_TO_KIND[inferClientType(client.name)];
}

export function agentLabelFromClient(client: ClientIdentity): string {
  const kind = agentKindFromClient(client);
  if (kind !== 'unknown') return LABELS[kind];
  return client.name?.trim() ? client.name.trim() : t('AI agent');
}

export function agentLabel(task: TaskDto): string {
  return agentLabelFromClient(task.owner.client);
}

export function agentKind(task: TaskDto): AgentKind {
  return agentKindFromClient(task.owner.client);
}

const ASSETS = {
  codebuddy: 'agent-icons/codebuddy.svg',
  workbuddy: 'agent-icons/workbuddy.png',
  zcode: 'agent-icons/zcode.png',
  qoder: 'agent-icons/qoder.svg',
  claude: 'agent-icons/claude.png',
  codex: 'agent-icons/codex.png',
  dsh: 'agent-icons/dsh.png',
  cursor: 'agent-icons/cursor.png',
};

function VectorGlyph({ children }: { children: ComponentChildren }) {
  return (
    <svg
      class="agent-glyph"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

// Known agents use local bundled marks (see public/agent-icons/README.md) or
// crisp inline vector glyphs. Nothing is ever loaded from the network, and vector
// glyphs inherit `currentColor` to match both Light and Dark themes.
export function AgentIcon({ kind }: { kind: AgentKind }) {
  switch (kind) {
    case 'codebuddy':
    case 'workbuddy':
    case 'zcode':
    case 'qoder':
    case 'claude':
    case 'codex':
    case 'dsh':
    case 'cursor':
      return (
        <img
          class="agent-glyph"
          src={chrome.runtime.getURL(ASSETS[kind])}
          alt=""
          aria-hidden="true"
        />
      );
    case 'gemini':
      return (
        <VectorGlyph>
          <path
            fill="currentColor"
            stroke="none"
            d="M12 2.5C12.9 7.8 16.2 11.1 21.5 12c-5.3.9-8.6 4.2-9.5 9.5-.9-5.3-4.2-8.6-9.5-9.5 5.3-.9 8.6-4.2 9.5-9.5z"
          />
        </VectorGlyph>
      );
    case 'antigravity':
      return (
        <VectorGlyph>
          <path d="M5 18.5 12 4.5l7 14" />
          <path d="M7.5 15.5c2.6-2.2 6.4-2.2 9 0" />
        </VectorGlyph>
      );
    case 'windsurf':
      return (
        <VectorGlyph>
          <path d="M3.5 9.5c2.4-2.6 5.2-2.6 7.5 0s5.1 2.6 7.5 0" />
          <path d="M3.5 15c2.4-2.6 5.2-2.6 7.5 0s5.1 2.6 7.5 0" />
        </VectorGlyph>
      );
    case 'copilot':
      return (
        <VectorGlyph>
          <path d="M4 13.5c0-3.6 3.2-6.2 8-6.2s8 2.6 8 6.2v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2z" />
          <path d="M9.5 7.4 10.5 5h3l1 2.4" />
          <rect
            x="7.2"
            y="11"
            width="3.2"
            height="3.4"
            rx="0.9"
            fill="currentColor"
            stroke="none"
          />
          <rect
            x="13.6"
            y="11"
            width="3.2"
            height="3.4"
            rx="0.9"
            fill="currentColor"
            stroke="none"
          />
        </VectorGlyph>
      );
    case 'cline':
      return (
        <VectorGlyph>
          <rect x="4" y="6.5" width="16" height="12" rx="3" />
          <path d="M9.8 11.2 8.2 12.6l1.6 1.4M14.2 11.2 15.8 12.6l-1.6 1.4M12 3.5v3" />
        </VectorGlyph>
      );
    case 'roo-code':
      return (
        <VectorGlyph>
          <path d="M6.5 18.5V8.5l4-4 2.8 4 4.7 2.4-3.6 2 2.6 5.6" />
          <circle
            cx="12.8"
            cy="9.6"
            r="0.9"
            fill="currentColor"
            stroke="none"
          />
        </VectorGlyph>
      );
    case 'zed':
      return (
        <VectorGlyph>
          <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" />
          <path d="M8 8.5h8l-8 7h8" />
        </VectorGlyph>
      );
    case 'opencode':
      return (
        <VectorGlyph>
          <path
            fill="currentColor"
            fillRule="evenodd"
            stroke="none"
            d="M16 6H8v12h8V6zm4 16H4V2h16v20z"
          />
        </VectorGlyph>
      );
    case 'aider':
      return (
        <VectorGlyph>
          <path d="M5 18.5 10.6 5.5h2.8L19 18.5M7.8 14.2h8.4" />
        </VectorGlyph>
      );
    case 'amp':
      return (
        <VectorGlyph>
          <path
            fill="currentColor"
            stroke="none"
            d="M13.5 2.5 5.5 13h5.4l-1 8.5 8.6-11h-5.4z"
          />
        </VectorGlyph>
      );
    case 'kiro':
      return (
        <VectorGlyph>
          <path d="M6 19.5V11a6 6 0 0 1 12 0v8.5l-2.5-1.8-2 1.8-1.5-1.8-1.5 1.8-2-1.8z" />
          <circle cx="10" cy="11" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="14" cy="11" r="1.1" fill="currentColor" stroke="none" />
        </VectorGlyph>
      );
    case 'trae':
      return (
        <VectorGlyph>
          <path d="M4.5 6h15M12 6v13M7.5 10.5v4.5M16.5 10.5v4.5" />
        </VectorGlyph>
      );
    case 'qwen':
      return (
        <VectorGlyph>
          <polygon points="12,3 19.5,7.3 19.5,16.7 12,21 4.5,16.7 4.5,7.3" />
          <circle cx="12" cy="12" r="2.8" />
          <path d="M14.1 14.1 17.5 17.5" />
        </VectorGlyph>
      );
    case 'augment':
      return (
        <VectorGlyph>
          <path d="M5 17.5 12 6.5l7 11" />
          <path d="M8.5 17.5 12 12l3.5 5.5" />
        </VectorGlyph>
      );
    case 'jetbrains':
      return (
        <VectorGlyph>
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="M8 15.5h6.5" strokeWidth="2.2" />
          <path d="M8.5 8.5v3a1.3 1.3 0 0 1-1.3 1.3M12 8.5h2.4a1.2 1.2 0 0 1 0 2.4H12v-2.4z" />
        </VectorGlyph>
      );
    case 'continue':
      return (
        <VectorGlyph>
          <path
            fill="currentColor"
            stroke="none"
            d="M4.5 7 11 12l-6.5 5zM12.5 7 19 12l-6.5 5z"
          />
        </VectorGlyph>
      );
    case 'goose':
      return (
        <VectorGlyph>
          <path d="M5 16.5c2.5 0 4.5-1.5 5.5-4.5L13 6.5c.8-1.5 2.5-2 4-1l2 1.2-2.8 1.5-1 4.8c-.7 3.2-3.2 5-6.7 5H5z" />
        </VectorGlyph>
      );
    case 'warp':
      return (
        <VectorGlyph>
          <path d="M4.5 17.5 9.5 6.5h10l-5 11z" />
          <path d="M9.5 12h5.5" />
        </VectorGlyph>
      );
    case 'manus':
      return (
        <VectorGlyph>
          <path d="M5 18.5V7l4.5 6.2L12 9.8l2.5 3.4L19 7v11.5" />
        </VectorGlyph>
      );
    case 'openclaw':
      return (
        <VectorGlyph>
          <path d="M6.5 6.5c1.5 3.5 2.2 7.2 2 11M12 5c1 4 1.2 8.2.5 13.5M17.5 6.5c-.8 3.5-1.8 7.2-3 11" />
        </VectorGlyph>
      );
    case 'unknown':
      return (
        <VectorGlyph>
          <rect x="4.5" y="7" width="15" height="10.5" rx="2.5" />
          <circle cx="9" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <path d="M9.5 15h5M12 3.5v3.5" />
        </VectorGlyph>
      );
  }
}

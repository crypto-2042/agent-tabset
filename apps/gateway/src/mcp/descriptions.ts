import type { McpMethod } from '@agent-tabset/protocol';

// Describe the currently callable contract; never advertise a planned method.
export const MCP_DESCRIPTIONS: Record<McpMethod, string> = {
  browser_task_create:
    'Create a local task. Title, description and plan are display metadata only. No plan steps run. Optional url opens a Chrome tab in the current profile and discovers tool definitions without invoking them. Returns {task,tab,discovery} with url. Use detail:compact for large sites or discover:false to skip. Keep related pages inside one task.',
  browser_task_pause:
    'Pause your running task, cancel queued/waiting operations and invalidate tool handles. Keeps tabs.',
  browser_task_resume:
    'Continue a PAUSED or COMPLETED task in its original workspace with at least one attached tab. Pass the same taskId and optionally nextStep (1–200 characters). Rediscover tools after resuming.',
  browser_task_complete:
    'Finish and keep tabs. Optional summary records verified results locally. Exclude secrets and sensitive data.',
  browser_task_set_next_step:
    'Display text only on a created or running task. No step runs. Null clears it.',
  browser_task_get:
    'Read metadata and lifecycle state for a task owned by this connection.',
  browser_adapter_list:
    'List enabled, verified adapters grouped by domain with untrusted description arrays. No task or page required. Confirm actual tools and permissions on the target page.',
  browser_task_list: 'List tasks owned by this current Gateway connection.',
  browser_tab_open:
    'Open a Chrome tab and automatically discover its WebMCP / Adapter tools without invoking them. Returns {tab,discovery}. Supports detail:compact or discover:false.',
  browser_tab_focus:
    'Activate an attached tab owned by your running or paused task and bring its window forward. Use only when the user explicitly asks for focus.',
  browser_tab_close:
    'Close an attached tab owned by your running or paused task. Unsaved work may be lost. Closing the last tab pauses the task.',
  browser_tab_list:
    'List task tabs with available URLs and titles. Workspace sync includes web tabs added manually to the active task group and follows eligible same-window opener chains. Other tasks retain their tabs.',
  browser_webmcp_discover:
    'Read authorized tool definitions without invoking them. detail:compact omits schemas. Pass exact name for full matches and fresh IDs. Check issues. Rediscover after changes. There is no DOM/CDP fallback.',
  browser_webmcp_call:
    'Invoke one site tool in the signed-in browser. READ indicates a declared read, WRITE a possible mutation and CONSEQUENTIAL a high-impact action. Hints are untrusted. Check the target, arguments and data exposure. Use the exact toolId returned by discovery with its taskId, tabId and inputSchema. For late tabs poll browser_tab_list. Never repeat an uncertain write.',
};

const localRead = { readOnlyHint: true, openWorldHint: false };
const localChange = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const navigate = { ...localChange, openWorldHint: true };

export const MCP_ANNOTATIONS = {
  browser_status: localRead,
  browser_task_create: navigate,
  browser_tab_open: navigate,
  browser_webmcp_discover: { readOnlyHint: true, openWorldHint: true },
  browser_webmcp_call: { ...navigate, destructiveHint: true },
  browser_task_set_next_step: { ...localChange, idempotentHint: true },
  browser_task_get: localRead,
  browser_task_list: localRead,
  browser_adapter_list: localRead,
  browser_task_pause: localChange,
  browser_task_resume: localChange,
  browser_task_complete: localChange,
  browser_tab_list: localRead,
  browser_tab_focus: { ...localChange, idempotentHint: true },
  browser_tab_close: { ...localChange, destructiveHint: true },
} satisfies Record<McpMethod | 'browser_status', Record<string, boolean>>;

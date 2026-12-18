import type { McpMethod } from '@agent-tabset/protocol';

// Describe the currently callable contract; never advertise a planned method.
export const MCP_DESCRIPTIONS: Record<McpMethod, string> = {
  browser_task_create:
    'Create a task. With url returns {task,tab,discovery}. Use detail:compact for large sites or discover:false to skip. Keep related pages inside one task.',
  browser_task_pause:
    'Pause your running task, cancel queued/waiting operations and invalidate tool handles. Keeps tabs.',
  browser_task_resume:
    'Continue a PAUSED or COMPLETED task in its original workspace with at least one attached tab. Pass the same taskId and optionally nextStep (1–200 characters). Rediscover tools after resuming.',
  browser_task_complete:
    'Finish and keep tabs. Optional summary records verified results locally. Exclude secrets and sensitive data.',
  browser_task_set_next_step:
    'Show the intended next step on a created or running task. Null clears it.',
  browser_task_get:
    'Read metadata and lifecycle state for a task owned by this connection.',
  browser_adapter_list:
    'List enabled, verified adapters grouped by domain with untrusted description arrays. No task or page required. Confirm actual tools and permissions on the target page.',
  browser_task_list: 'List tasks owned by this current Gateway connection.',
  browser_tab_open:
    'Open a page and automatically discover its WebMCP / Adapter tools. Returns {tab,discovery}. Supports detail:compact or discover:false.',
  browser_tab_focus:
    'Activate an attached tab owned by your running or paused task and bring its window forward. Use only when the user explicitly asks for focus.',
  browser_tab_close:
    'Close an attached tab owned by your running or paused task. Closing the last tab pauses the task.',
  browser_tab_list:
    'List attached tabs belonging to your task, including eligible same-window tabs Chrome links to an owned opener even after the call returned, with available URL/title metadata.',
  browser_webmcp_discover:
    'Discover authorized tools. detail:compact omits schemas. Pass exact name for full matches and fresh IDs. Check issues. Rediscover after changes. There is no DOM/CDP fallback.',
  browser_webmcp_call:
    'Use the exact toolId returned by discovery with its taskId, tabId and inputSchema. For late tabs poll browser_tab_list. Never repeat an uncertain write.',
};

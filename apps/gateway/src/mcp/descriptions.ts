import type { McpMethod } from '@agent-tabset/protocol';

// Describe the currently callable contract; never advertise a planned method.
export const MCP_DESCRIPTIONS: Record<McpMethod, string> = {
  browser_task_create:
    'For a requested continuation use browser_task_list and browser_task_resume on the original task instead. Create a task owned by this Gateway connection. Pass title plus optional description (<=500 chars), plan (<=10 short steps), and url. With url, the same call opens that HTTP(S) page and returns {task, tab, discovery:{tools, reason?}}; set discover:false to skip discovery. Omit plan if the route depends on what you discover. Keep related pages inside one task using browser_tab_open.',
  browser_task_pause:
    'Pause your running task, cancel queued/waiting operations and invalidate tool handles. Keeps tabs.',
  browser_task_resume:
    'Continue a PAUSED or COMPLETED task in its original workspace with at least one attached tab. Pass the same taskId and optionally nextStep (1–200 characters). Rediscover tools after resuming.',
  browser_task_complete:
    'Complete your created, running or paused task and stop further tool execution. Keeps tabs for inspection and explicit continuation via browser_task_resume.',
  browser_task_set_next_step:
    'Show your current intended next step on the task card. Use a short description (1–200 characters after trimming) or null to clear it. Only available on your created or running task. This changes display context only.',
  browser_task_get:
    'Read metadata and lifecycle state for a task owned by this connection.',
  browser_task_list: 'List tasks owned by this current Gateway connection.',
  browser_tab_open:
    'Open an HTTP(S) URL as a new tab in your created or running task workspace and automatically discover its WebMCP / Adapter tools (pass discover:false to skip discovery). Use the returned tab.tabId with that page’s tools. Use this to open a URL a tool explicitly asks you to open when the call did not already return openedTab.',
  browser_tab_focus:
    'Focus an attached tab owned by your running or paused task.',
  browser_tab_close:
    'Close an attached tab owned by your running or paused task. Closing the last tab pauses the task.',
  browser_tab_list:
    'List attached tabs belonging to your task, including eligible same-window tabs Chrome links to an owned opener even after the call returned, with available URL/title metadata.',
  browser_webmcp_discover:
    'Discover native WebMCP and installed Adapter tools in an owned tab of a running task; requires host permission. Adapter discovery reads declarations without running code. Check issues for unavailable providers. Rediscover after tool changes, navigation or site access changes. Unsupported pages return no tools; there is no DOM/CDP fallback.',
  browser_webmcp_call:
    'Call an exact toolId returned by discovery for your running task and owned tab. The taskId, tabId and toolId triple must belong together. Chrome focuses the owned tab before invocation. If the call returns openedTab, continue with browser_webmcp_discover({taskId, tabId: openedTab.tabId}) using the same task. If a new tab is expected, briefly poll browser_tab_list in the same Task for a late tab or missing URL. Discover tools once its HTTP(S) URL appears. Never repeat the click to check. Chrome can still block popups that require a user gesture. On USER_GESTURE_REQUIRED, ask the user to act on the page.',
};

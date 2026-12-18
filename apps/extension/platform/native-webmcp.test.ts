import { afterEach, expect, it, vi } from 'vitest';
import { runNative, parseNativeDiscovery } from './native-webmcp.js';

afterEach(() => vi.unstubAllGlobals());
function page() {
  const win = {};
  const origin = 'https://example.org';
  const executeTool = vi
    .fn<(tool: unknown, args: unknown, options: unknown) => Promise<string>>()
    .mockResolvedValue('ok');
  const context = Object.assign(new EventTarget(), {
    getTools: vi.fn(),
    executeTool,
  });
  vi.stubGlobal('window', Object.assign(win, { top: win }));
  vi.stubGlobal('document', { modelContext: context });
  vi.stubGlobal('location', { origin });
  const tool = {
    name: 'read',
    description: 'read',
    origin,
    source: win,
    inputSchema: { type: 'object' },
  };
  const call = () =>
    runNative({
      kind: 'call',
      name: 'read',
      origin,
      invocation: 'test',
      deadline: Date.now() + 5000,
      arguments: {},
      generation: 'abc',
    });
  return { context, tool, call, win };
}
it('reads Tool attributes, drops foreign, ambiguous and malformed entries and handles null schemas', async () => {
  const { tool, context, win } = page();
  context.getTools.mockResolvedValue([
    Object.create({
      ...tool,
      title: 'Read',
      inputSchema: null,
      outputSchema: { type: 'string' },
      annotations: { debugging: true },
    }),
    { ...tool, source: null, window: win, name: 'foreign' },
    { ...tool, name: 'invalid', inputSchema: '{' },
    { ...tool, name: 'duplicate' },
    { ...tool, name: 'duplicate' },
  ]);
  const result = parseNativeDiscovery(await runNative({ kind: 'preview' }));
  expect(result).toMatchObject({
    ok: true,
    tools: [
      {
        name: 'read',
        title: 'Read',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'string' },
        annotations: { debugging: true },
      },
    ],
  });
});
it('executes the discovered registration once and rejects replacement on toolchange', async () => {
  const { tool, context, call } = page();
  context.getTools.mockResolvedValue([tool]);
  await runNative({ kind: 'discover', generation: 'abc' });
  context.getTools.mockResolvedValue([{ ...tool }]);
  expect(await call()).toEqual({ ok: true, value: 'ok' });
  expect(context.executeTool.mock.calls[0]?.[0]).toBe(tool);
  context.dispatchEvent(new Event('toolchange'));
  expect(await call()).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
  expect(context.executeTool).toHaveBeenCalledTimes(1);
});
it('reports a native callback exception without copying its message', async () => {
  const { tool, context, call } = page();
  context.getTools.mockResolvedValue([tool]);
  await runNative({ kind: 'discover', generation: 'abc' });
  context.executeTool.mockRejectedValue(new ReferenceError('private message'));
  expect(await call()).toEqual({
    ok: false,
    code: 'WEBMCP_EXECUTION_FAILED',
    fault: { stage: 'callback', exception: 'ReferenceError' },
  });
  expect(context.executeTool).toHaveBeenCalledTimes(1);
});

it('uses string arguments for pre-155 tools and rejects silent schema drift', async () => {
  const { tool, context, call, win } = page();
  const old = {
    name: tool.name,
    description: tool.description,
    origin: tool.origin,
    window: win,
    inputSchema: '{"type":"object"}',
  };
  context.getTools.mockResolvedValue([old]);
  await runNative({ kind: 'discover', generation: 'abc' });
  await call();
  expect(context.executeTool).toHaveBeenCalledWith(
    old,
    '{}',
    expect.anything(),
  );
  context.getTools.mockResolvedValue([
    { ...old, inputSchema: '{"type":"object","required":["q"]}' },
  ]);
  expect(await call()).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
  expect(context.executeTool).toHaveBeenCalledTimes(1);
});

it('waits for an async registration and keeps preview independent of call handles', async () => {
  const { context, tool, call } = page();
  context.getTools.mockResolvedValueOnce([]).mockResolvedValue([tool]);
  const waiting = runNative({ kind: 'discover', generation: 'abc' });
  await Promise.resolve();
  context.dispatchEvent(new Event('toolchange'));
  expect(await waiting).toMatchObject({ tools: [{ name: 'read' }] });
  await runNative({ kind: 'preview' });
  expect(await call()).toMatchObject({ ok: true });
  await runNative({ kind: 'discover', generation: 'replacement' });
  expect(await call()).toMatchObject({ code: 'WEBMCP_TOOL_NOT_FOUND' });
  expect(context.executeTool).toHaveBeenCalledTimes(1);
});

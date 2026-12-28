import { PassThrough } from 'node:stream';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  serveStdio,
  StdioServerTransport,
} from '@modelcontextprotocol/server/stdio';
import { describe, expect, it } from 'vitest';
import {
  parse,
  RpcResponseSchema,
  JsonObjectSchema,
} from '@agent-tabset/protocol';
import type { ClientIdentity, RpcRequest } from '@agent-tabset/protocol';
import {
  createGatewayServer,
  resolveClientIdentity,
} from '../src/mcp/server.js';
import type { BrowserTransport } from '../src/transport/browser-transport.js';

describe('MCP gateway', () => {
  it('serves fourteen schema-described tools and routes validated calls through transport', async () => {
    const calls: RpcRequest[] = [];
    let connected: { type?: string; name?: string } | undefined;
    const transport: BrowserTransport = {
      status: () =>
        Promise.resolve({ state: 'unpaired', gatewayVersion: '2.0.0' }),
      connect: (client) => {
        connected = client;
        return Promise.resolve();
      },
      close: async () => {},
      request: (request) => {
        calls.push(request);
        return Promise.resolve(
          parse(RpcResponseSchema, {
            protocolVersion: 2,
            id: request.id,
            connectionId: request.connectionId,
            method: request.method,
            status: 'success',
            result: { tasks: [] },
          }),
        );
      },
    };
    const server = createGatewayServer(transport);
    const [client, host] = InMemoryTransport.createLinkedPair();
    const replies: unknown[] = [];
    client.onmessage = (message) => {
      replies.push(message);
    };
    await server.connect(host);
    await client.start();
    try {
      await client.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'claude-code', version: '2.1.308' },
        },
      });
      await expect.poll(() => replies.length).toBe(1);
      await client.send({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      await client.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });
      await expect.poll(() => replies.length).toBe(2);
      expect(JSON.stringify(replies[1])).toContain(
        '\"required\":[\"taskId\",\"url\"]',
      );
      const listing = parse(
        JsonObjectSchema,
        parse(JsonObjectSchema, replies[1])['result'],
      )['tools'];
      if (!Array.isArray(listing)) throw new Error('Missing tool listing');
      const descriptions = new Map<string, string>();
      for (const entry of listing) {
        const tool = parse(JsonObjectSchema, entry);
        const name = tool['name'];
        const description = tool['description'];
        if (typeof name !== 'string' || typeof description !== 'string')
          throw new Error('Missing tool description');
        descriptions.set(name, description);
        expect(tool['annotations']).toMatchObject({
          readOnlyHint: [
            'browser_status',
            'browser_task_get',
            'browser_task_list',
            'browser_adapter_list',
            'browser_tab_list',
            'browser_webmcp_discover',
          ].includes(name),
          openWorldHint: [
            'browser_task_create',
            'browser_tab_open',
            'browser_webmcp_discover',
            'browser_webmcp_call',
          ].includes(name),
        });
        if (
          name === 'browser_task_create' ||
          name === 'browser_webmcp_call' ||
          name === 'browser_tab_close'
        )
          expect(tool['annotations']).toMatchObject({
            destructiveHint: name !== 'browser_task_create',
            idempotentHint: false,
          });
      }
      expect(JSON.stringify(replies[0])).toContain(
        'browser_task_create({title, url, description?, plan?})',
      );
      expect(JSON.stringify(replies[0])).toContain('poll browser_tab_list');
      expect(descriptions.get('browser_webmcp_call')).toContain(
        'poll browser_tab_list',
      );
      expect(descriptions.size).toBe(15);
      expect(descriptions.has('browser_status')).toBe(true);
      expect(parse(JsonObjectSchema, listing[0] as unknown)['name']).toBe(
        'browser_task_create',
      );
      expect(descriptions.get('browser_task_create')).toContain(
        'Keep related pages inside one task',
      );
      expect(descriptions.get('browser_tab_open')).toContain(
        'automatically discover its WebMCP / Adapter tools',
      );
      expect(descriptions.get('browser_task_resume')).toContain(
        'Rediscover tools after resuming',
      );
      expect(descriptions.get('browser_webmcp_discover')).toContain(
        'no DOM/CDP fallback',
      );
      expect(descriptions.get('browser_webmcp_call')).toContain(
        'exact toolId returned by discovery',
      );
      for (const action of ['pause', 'resume', 'complete', 'set_next_step'])
        expect(JSON.stringify(replies[1])).toContain(`browser_task_${action}`);
      await client.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_task_list', arguments: {} },
      });
      await expect.poll(() => calls.length).toBe(1);
      await expect.poll(() => replies.length).toBe(3);
      expect(replies[2]).toMatchObject({
        result: {
          isError: false,
          content: [{ type: 'text', text: '{"tasks":[]}' }],
        },
      });
      expect(connected).toMatchObject({
        type: 'claude-code',
        name: 'claude-code',
      });
      await client.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'browser_tab_open', arguments: { tabId: 7 } },
      });
      await expect.poll(() => replies.length).toBe(4);
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(replies[3])).toContain('INVALID_ARGUMENT');
      for (const args of [{}, { taskId: 'invalid' }]) {
        await client.send({
          jsonrpc: '2.0',
          id: replies.length + 1,
          method: 'tools/call',
          params: { name: 'browser_status', arguments: args },
        });
        await expect
          .poll(() => replies.length)
          .toBe(Object.keys(args).length ? 6 : 5);
      }
      expect(JSON.stringify(replies[4])).toContain('CONNECT_IN_SETTINGS');
      expect(JSON.stringify(replies[5])).toContain('INVALID_ARGUMENT');
      expect(calls).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('MCP fast acquisition', () => {
  it('creates a task, opens the URL and returns discovered tools in one call', async () => {
    const calls: RpcRequest[] = [];
    const task = {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Fast',
      owner: { connectionId: crypto.randomUUID(), client: { type: 'unknown' } },
      state: { status: 'CREATED' },
      createdAt: 1,
      updatedAt: 1,
    };
    const tab = {
      taskId: task.id,
      tabId: 7,
      url: 'https://example.test/',
    };
    const tool = {
      id: 'native:fast',
      taskId: task.id,
      tabId: 7,
      documentId: 'doc',
      name: 'read',
      description: 'Read fixture',
      origin: 'https://example.test',
      source: 'native',
      inputSchema: {},
      annotations: { readOnlyHint: true },
      discoveredAt: 1,
    };
    const transport: BrowserTransport = {
      connect: async () => {},
      close: async () => {},
      request: (request) => {
        calls.push(request);
        const result =
          request.method === 'browser_task_create'
            ? { task }
            : request.method === 'browser_tab_open'
              ? { tab }
              : request.method === 'browser_webmcp_discover'
                ? { tools: [tool] }
                : { tasks: [] };
        return Promise.resolve(
          parse(RpcResponseSchema, {
            protocolVersion: 2,
            id: request.id,
            connectionId: request.connectionId,
            method: request.method,
            status: 'success',
            result,
          }),
        );
      },
    };
    const server = createGatewayServer(transport);
    const [client, host] = InMemoryTransport.createLinkedPair();
    const replies: unknown[] = [];
    client.onmessage = (message) => {
      replies.push(message);
    };
    await server.connect(host);
    await client.start();
    try {
      await client.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'claude-code', version: '2.1.308' },
        },
      });
      await expect.poll(() => replies.length).toBe(1);
      await client.send({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      await client.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'browser_task_create',
          arguments: {
            title: 'Fast',
            url: 'https://example.test/',
            detail: 'compact',
          },
        },
      });
      await expect.poll(() => replies.length).toBe(2);
      expect(calls.map((call) => call.method)).toEqual([
        'browser_task_create',
        'browser_tab_open',
        'browser_webmcp_discover',
      ]);
      const reply = parse(
        JsonObjectSchema,
        parse(JsonObjectSchema, replies[1])['result'],
      );
      const content = reply['content'];
      if (!Array.isArray(content)) throw new Error('Missing content');
      const text = parse(JsonObjectSchema, content[0])['text'];
      if (typeof text !== 'string') throw new Error('Missing text');
      const payload = parse(JsonObjectSchema, JSON.parse(text));
      expect(text).not.toContain('inputSchema');
      expect(payload['task']).toMatchObject({ id: task.id });
      expect(payload['tab']).toMatchObject({ tabId: 7 });
      expect(payload['discovery']).toMatchObject({
        tools: [{ id: tool.id }],
      });
      expect(calls[0]?.params).toEqual({ title: 'Fast' });
      await client.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'browser_tab_open',
          arguments: {
            taskId: task.id,
            url: 'https://example.test/2',
          },
        },
      });
      await expect.poll(() => replies.length).toBe(3);
      expect(calls.map((call) => call.method)).toEqual([
        'browser_task_create',
        'browser_tab_open',
        'browser_webmcp_discover',
        'browser_tab_open',
        'browser_webmcp_discover',
      ]);
      const tabReply = parse(
        JsonObjectSchema,
        parse(JsonObjectSchema, replies[2])['result'],
      );
      const tabContent = tabReply['content'];
      if (!Array.isArray(tabContent)) throw new Error('Missing content');
      const tabText = parse(JsonObjectSchema, tabContent[0])['text'];
      if (typeof tabText !== 'string') throw new Error('Missing text');
      expect(tabText).toContain('inputSchema');
      expect(parse(JsonObjectSchema, JSON.parse(tabText))).toMatchObject({
        tab: { tabId: 7 },
        discovery: { tools: [{ id: tool.id }] },
      });
      // discover: false opts out of automatic discovery.
      await client.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'browser_tab_open',
          arguments: {
            taskId: task.id,
            url: 'https://example.test/3',
            discover: false,
          },
        },
      });
      await expect.poll(() => replies.length).toBe(4);
      expect(calls.map((call) => call.method)).toEqual([
        'browser_task_create',
        'browser_tab_open',
        'browser_webmcp_discover',
        'browser_tab_open',
        'browser_webmcp_discover',
        'browser_tab_open',
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('client identity resolution', () => {
  it('reads clientInfo from 2026-07-28 per-request stdio envelopes', async () => {
    let connected: ClientIdentity | undefined;
    const transport: BrowserTransport = {
      connect: (client) => {
        connected = client;
        return Promise.resolve();
      },
      close: async () => {},
      request: (request) =>
        Promise.resolve(
          parse(RpcResponseSchema, {
            protocolVersion: 2,
            id: request.id,
            connectionId: request.connectionId,
            method: request.method,
            status: 'success',
            result: { tasks: [] },
          }),
        ),
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let buffer = '';
    const replies: unknown[] = [];
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line) replies.push(JSON.parse(line));
      }
    });
    const handle = serveStdio(
      () => createGatewayServer(transport, undefined, { env: {} }),
      { transport: new StdioServerTransport(stdin, stdout) },
    );
    try {
      stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'browser_task_list',
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': {
                name: 'claude-code',
                title: 'Claude Code',
                version: '2.1.273',
              },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        })}\n`,
      );
      await expect.poll(() => replies.length).toBe(1);
      expect(connected).toEqual({
        type: 'claude-code',
        name: 'claude-code',
        version: '2.1.273',
      });
    } finally {
      await handle.close();
    }
  });

  it('distinguishes WorkBuddy from its embedded CodeBuddy client', () => {
    expect(resolveClientIdentity({ name: 'WorkBuddy' }, {}).type).toBe(
      'workbuddy',
    );
    expect(
      resolveClientIdentity({ name: 'codebuddy', title: 'Work Buddy' }, {})
        .type,
    ).toBe('workbuddy');
    expect(
      resolveClientIdentity(
        { name: 'CodeBuddy' },
        {
          AGENT_TABSET_CLIENT: 'workbuddy',
          CODEBUDDY_SERVICE_PROXY_URL: 'local',
        },
      ).type,
    ).toBe('workbuddy');
  });

  it('identifies CodeBuddy when it uses the MCP server name as its own', () => {
    expect(
      resolveClientIdentity(
        { name: 'agent-tabset', version: '1.0.0' },
        { CODEBUDDY_SERVICE_PROXY_URL: 'http://127.0.0.1' },
      ).type,
    ).toBe('codebuddy');
    expect(resolveClientIdentity({ name: 'agent-tabset' }, {}).type).toBe(
      'unknown',
    );
    expect(
      resolveClientIdentity(
        { name: 'agent-tabset' },
        { AGENT_TABSET_CLIENT: 'codebuddy', CODEX_THREAD_ID: 'inherited' },
      ).type,
    ).toBe('codebuddy');
    expect(
      resolveClientIdentity(
        { name: 'codex' },
        { CODEBUDDY_SERVICE_PROXY_URL: 'http://127.0.0.1' },
      ).type,
    ).toBe('codex');
  });

  it('preserves client type when version is missing, empty or overlong, and supports title/env fallbacks', () => {
    expect(
      resolveClientIdentity({ name: 'claude-code', version: undefined }, {}),
    ).toEqual({ type: 'claude-code', name: 'claude-code' });
    expect(
      resolveClientIdentity({ name: 'claude-code', version: '' }, {}),
    ).toEqual({ type: 'claude-code', name: 'claude-code' });
    const longVersion = '2.1.0-' + 'x'.repeat(80);
    expect(
      resolveClientIdentity({ name: 'claude-code', version: longVersion }, {}),
    ).toEqual({
      type: 'claude-code',
      name: 'claude-code',
      version: longVersion.slice(0, 64),
    });
    expect(
      resolveClientIdentity(
        { name: 'mcp-host', title: 'Claude Code', version: '2.1.0' },
        {},
      ),
    ).toEqual({
      type: 'claude-code',
      name: 'mcp-host',
      version: '2.1.0',
    });
    expect(resolveClientIdentity(undefined, { CLAUDECODE: '1' })).toEqual({
      type: 'claude-code',
    });
    expect(
      resolveClientIdentity(
        { name: 'custom-wrapper', version: '1.0' },
        { CLAUDE_CODE_ENTRYPOINT: 'cli' },
      ),
    ).toEqual({
      type: 'claude-code',
      name: 'custom-wrapper',
      version: '1.0',
    });
    expect(resolveClientIdentity(undefined, {})).toEqual({ type: 'unknown' });
  });
});

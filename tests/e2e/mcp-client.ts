import { spawn } from 'node:child_process';
import { JsonObjectSchema, parse } from '../../packages/protocol/src/index.js';
import type { McpMethod } from '../../packages/protocol/src/index.js';

export class TestMcpClient {
  private child;
  private sequence = 0;
  private buffer = '';
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  stderr = '';
  constructor(config: string, pluginClient?: 'codebuddy' | 'workbuddy') {
    this.child = spawn(process.execPath, ['apps/gateway/dist/cli.js'], {
      env: {
        ...process.env,
        AGENT_TABSET_CONFIG: config,
        ...(pluginClient ? { AGENT_TABSET_CLIENT: pluginClient } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (text: string) => {
      this.stderr += text;
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (text: string) => {
      this.buffer += text;
      let end: number;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line) continue;
        try {
          const value: unknown = JSON.parse(line);
          const message = parse(JsonObjectSchema, value);
          if (typeof message['id'] !== 'number') continue;
          const pending = this.pending.get(message['id']);
          if (!pending) continue;
          this.pending.delete(message['id']);
          clearTimeout(pending.timer);
          if (message['error'])
            pending.reject(new Error(JSON.stringify(message['error'])));
          else pending.resolve(message['result']);
        } catch (error) {
          for (const request of this.pending.values())
            request.reject(
              error instanceof Error
                ? error
                : new Error('Malformed MCP response'),
            );
        }
      }
    });
    this.child.on('exit', () => {
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error(`Gateway exited: ${this.stderr}`));
      }
      this.pending.clear();
    });
  }
  request(method: string, params: unknown): Promise<unknown> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout: ${this.stderr}`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
      );
    });
  }
  async initialize(name = 'AgentTabset E2E'): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name, version: '1' },
    });
    this.child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) +
        '\n',
    );
  }
  async call(
    method: McpMethod | 'browser_status',
    params: unknown,
  ): Promise<unknown> {
    const response = parse(
      JsonObjectSchema,
      await this.request('tools/call', { name: method, arguments: params }),
    );
    const content = response['content'];
    if (!Array.isArray(content) || !content[0])
      throw new Error('No MCP content');
    const text = parse(JsonObjectSchema, content[0])['text'];
    if (typeof text !== 'string') throw new Error('No MCP text');
    const value: unknown = JSON.parse(text);
    return value;
  }
  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const closed = new Promise<void>((resolve) =>
      this.child.once('exit', () => resolve()),
    );
    this.child.stdin.end();
    await closed;
  }
}

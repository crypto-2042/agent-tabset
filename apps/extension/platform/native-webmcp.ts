import {
  parse,
  NativeCallSchema,
  NativeDiscoverySchema,
  NativeToolSchema,
  safeParse,
  RuntimeFailure,
  ToolDescriptorSchema,
  toolRisk,
} from '@agent-tabset/protocol';
import type {
  DiscoveryReason,
  JsonValue,
  ProviderCallResult,
  RuntimeTab,
  TaskId,
  ToolDescriptor,
} from '@agent-tabset/protocol';
import type { ReportStage, WebMcpProvider } from '../runtime/webmcp.js';

type NativeAction =
  | { kind: 'preview' }
  | { kind: 'discover'; generation: string }
  | {
      kind: 'call';
      generation: string;
      name: string;
      origin: string;
      invocation: string;
      deadline: number;
      arguments: { [key: string]: JsonValue };
    };
interface ModelContext {
  getTools(): Promise<unknown>;
  executeTool(
    tool: unknown,
    args: string | { [key: string]: JsonValue },
    options: { signal: AbortSignal },
  ): Promise<unknown>;
}

// Serialized by Chrome into MAIN world. Keep this function self-contained.
export async function runNative(action: NativeAction): Promise<unknown> {
  function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
  }
  function model(value: unknown): value is ModelContext {
    return (
      record(value) &&
      typeof value['getTools'] === 'function' &&
      (action.kind === 'preview' || typeof value['executeTool'] === 'function')
    );
  }
  const controller = new AbortController();
  if (action.kind === 'call') {
    if (
      Reflect.get(globalThis, action.invocation) === true ||
      Date.now() >= action.deadline
    )
      return { ok: false, code: 'REQUEST_CANCELLED' };
    Reflect.set(globalThis, action.invocation, controller);
  }
  let stage = 'native_lookup';
  try {
    const context: unknown = Reflect.get(document, 'modelContext');
    if (!model(context) || window !== window.top)
      return { ok: false, code: 'WEBMCP_UNAVAILABLE' };
    // A Tool is a non-serializable registration snapshot in Chrome 160.
    // Keep only the latest discovery in this document. The worker still owns
    // authorization and pins calls to the discovered Chrome documentId.
    const key = Symbol.for('AgentTabset.native.snapshot');
    const current = (): unknown => Reflect.get(window, key);
    let raw: unknown = await context.getTools();
    // An async SPA can register just after the first empty read. Wait only for
    // metadata reads. Never retry a callback or let page events schedule a call.
    if (
      action.kind !== 'call' &&
      Array.isArray(raw) &&
      raw.length === 0 &&
      context instanceof EventTarget
    ) {
      const changed = await new Promise<boolean>((resolve) => {
        const ready = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          context.removeEventListener('toolchange', ready);
          resolve(false);
        }, 250);
        context.addEventListener('toolchange', ready, { once: true });
      });
      if (changed) raw = await context.getTools();
    }

    if (!Array.isArray(raw) || raw.length > 1000)
      return { ok: false, code: 'WEBMCP_UNAVAILABLE' };
    const entries = new Map<
      string,
      { tool: Record<string, unknown>; metadata: Record<string, unknown> }
    >();
    const seen = new Set<string>();
    for (const item of raw) {
      try {
        if (
          !record(item) ||
          ('source' in item ? item['source'] : item['window']) !== window ||
          item['origin'] !== location.origin
        )
          continue;
        const name = item['name'];
        if (typeof name !== 'string') continue;
        if (seen.has(name)) {
          entries.delete(name);
          continue;
        }
        seen.add(name);
        const hints = item['annotations'];
        if (hints != null && !record(hints)) continue;
        const schema = (value: unknown): unknown =>
          typeof value === 'string' ? JSON.parse(value) : value;
        const metadata = {
          name,
          description: item['description'],
          ...(item['title'] != null ? { title: item['title'] } : {}),
          inputSchema:
            item['inputSchema'] == null
              ? { type: 'object', properties: {}, additionalProperties: false }
              : schema(item['inputSchema']),
          ...(item['outputSchema'] != null
            ? { outputSchema: schema(item['outputSchema']) }
            : {}),
          annotations: {
            readOnlyHint: hints?.['readOnlyHint'] ?? false,
            consequentialHint: hints?.['consequentialHint'] ?? false,
            untrustedContentHint: hints?.['untrustedContentHint'] ?? false,
            ...(hints?.['debugging'] === undefined
              ? {}
              : { debugging: hints['debugging'] }),
          },
        };
        // Ensure one cyclic or uncloneable descriptor cannot poison the list.
        if (JSON.stringify(metadata).length > 262144) continue;
        entries.set(name, { tool: item, metadata: structuredClone(metadata) });
      } catch {
        continue;
      }
    }
    if (action.kind !== 'call') {
      if (action.kind === 'discover') {
        const previous = current();
        if (record(previous) && previous['listener'] instanceof AbortController)
          previous['listener'].abort();
        const listener = new AbortController();
        const snapshot = { generation: action.generation, entries, listener };
        Reflect.set(window, key, snapshot);
        if (context instanceof EventTarget)
          context.addEventListener(
            'toolchange',
            () => {
              if (current() === snapshot) Reflect.deleteProperty(window, key);
            },
            { once: true, signal: listener.signal },
          );
      }
      return {
        ok: true,
        origin: location.origin,
        tools: Array.from(entries.values(), (e) => e.metadata),
      };
    }
    const snapshot = current();
    const live = entries.get(action.name);
    if (
      location.origin !== action.origin ||
      !live ||
      !record(snapshot) ||
      snapshot['generation'] !== action.generation ||
      !(snapshot['entries'] instanceof Map)
    )
      return { ok: false, code: 'WEBMCP_TOOL_NOT_FOUND' };
    const saved: unknown = snapshot['entries'].get(action.name);
    if (
      !record(saved) ||
      !record(saved['tool']) ||
      JSON.stringify(saved['metadata']) !== JSON.stringify(live.metadata)
    )
      return { ok: false, code: 'WEBMCP_TOOL_NOT_FOUND' };
    const tool = saved['tool'];
    if (
      tool['name'] !== action.name ||
      tool['origin'] !== action.origin ||
      ('source' in tool ? tool['source'] : tool['window']) !== window ||
      current() !== snapshot
    )
      return { ok: false, code: 'WEBMCP_TOOL_NOT_FOUND' };
    if (tool['inputSchema'] == null && Object.keys(action.arguments).length)
      return { ok: false, code: 'INVALID_ARGUMENT' };
    // Select the calling convention before dispatch. Never replay a callback.
    const input =
      typeof tool['inputSchema'] === 'string'
        ? JSON.stringify(action.arguments)
        : action.arguments;
    if (controller.signal.aborted || Date.now() >= action.deadline)
      return { ok: false, code: 'REQUEST_CANCELLED' };
    stage = 'callback';
    const value: unknown = await context.executeTool(tool, input, {
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(Math.max(1, action.deadline - Date.now())),
      ]),
    });
    return { ok: true, value };
  } catch (error) {
    if (action.kind !== 'call')
      return { ok: false, code: 'WEBMCP_EXECUTION_FAILED' };
    let exception = 'Unknown';
    try {
      if (error instanceof Error) {
        const name = error.name;
        if (typeof name === 'string' && name.length <= 20) exception = name;
      }
    } catch {}
    return {
      ok: false,
      code: 'WEBMCP_EXECUTION_FAILED',
      fault: { stage, exception },
    };
  } finally {
    if (action.kind === 'call')
      Reflect.deleteProperty(globalThis, action.invocation);
  }
}
function cancelNative(invocation: string): void {
  const controller: unknown = Reflect.get(globalThis, invocation);
  if (controller instanceof AbortController) controller.abort();
  else Reflect.set(globalThis, invocation, true);
}

function bounded<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      clean();
      reject(new RuntimeFailure('REQUEST_CANCELLED'));
    };
    const timer = setTimeout(() => {
      clean();
      reject(new RuntimeFailure('REQUEST_TIMEOUT'));
    }, 8000);
    signal?.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        clean();
        resolve(value);
      },
      () => {
        clean();
        reject(new RuntimeFailure('WEBMCP_EXECUTION_FAILED'));
      },
    );
    if (signal?.aborted) abort();
  });
}
// Serialized into MAIN world. Keep this function self-contained: it only reports
// whether the page exposes the native context, never what tools it holds.
function nativeContextPresent(): boolean {
  const context: unknown = Reflect.get(document, 'modelContext');
  return (
    typeof context === 'object' &&
    context !== null &&
    typeof Reflect.get(context, 'getTools') === 'function' &&
    typeof Reflect.get(context, 'executeTool') === 'function'
  );
}

export function parseNativeDiscovery(raw: unknown) {
  if (
    typeof raw === 'object' &&
    raw !== null &&
    Reflect.get(raw, 'ok') === true
  ) {
    const tools: unknown = Reflect.get(raw, 'tools');
    if (Array.isArray(tools) && tools.length <= 1000) {
      return parse(NativeDiscoverySchema, {
        ...raw,
        tools: tools.flatMap((value) => {
          const parsed = safeParse(NativeToolSchema, value);
          return parsed.success ? [parsed.output] : [];
        }),
      });
    }
  }
  return parse(NativeDiscoverySchema, raw);
}

export async function scanPage(
  tabId: number,
): Promise<ReturnType<typeof parseNativeDiscovery>> {
  try {
    const [injected] = await bounded(
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: runNative,
        args: [{ kind: 'preview' }],
      }),
    );
    return parseNativeDiscovery(injected?.result);
  } catch (cause) {
    return {
      ok: false,
      code: cause instanceof RuntimeFailure ? cause.code : 'WEBMCP_UNAVAILABLE',
    };
  }
}

export class NativeWebMcpProvider implements WebMcpProvider {
  async discover(
    taskId: TaskId,
    tab: RuntimeTab,
    signal: AbortSignal,
  ): Promise<ToolDescriptor[]> {
    if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    const generation = crypto.randomUUID();
    const results = await bounded(
      chrome.scripting.executeScript({
        target: { tabId: tab.tabId, frameIds: [0] },
        world: 'MAIN',
        func: runNative,
        args: [{ kind: 'discover', generation }],
      }),
      signal,
    );
    const result = results[0];
    if (!result?.documentId) throw new RuntimeFailure('WEBMCP_UNAVAILABLE');
    let native: ReturnType<typeof parseNativeDiscovery>;
    try {
      native = parseNativeDiscovery(result.result);
    } catch {
      throw new RuntimeFailure('WEBMCP_EXECUTION_FAILED');
    }
    if (!native.ok) throw new RuntimeFailure(native.code);
    if (!tab.url || native.origin !== new URL(tab.url).origin)
      throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
    if (
      new Set(native.tools.map((tool) => tool.name)).size !==
      native.tools.length
    )
      throw new RuntimeFailure('WEBMCP_EXECUTION_FAILED');
    const documentId = result.documentId;
    return native.tools.map((tool, index) => {
      const id = `native:${generation}:${index}:${toolRisk(tool)}`;
      return parse(ToolDescriptorSchema, {
        ...tool,
        id,
        taskId,
        tabId: tab.tabId,
        documentId,
        origin: native.origin,
        source: 'native',
        discoveredAt: Date.now(),
      });
    });
  }
  async explainEmpty(
    tab: RuntimeTab,
    signal: AbortSignal,
  ): Promise<DiscoveryReason> {
    if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    try {
      const results = await bounded(
        chrome.scripting.executeScript({
          target: { tabId: tab.tabId, frameIds: [0] },
          world: 'MAIN',
          func: nativeContextPresent,
        }),
        signal,
      );
      return results[0]?.result === true ? 'NO_TOOLS' : 'UNSUPPORTED_SITE';
    } catch {
      // A page we cannot inspect has no usable native context from our side.
      return 'UNSUPPORTED_SITE';
    }
  }
  async execute(
    tab: RuntimeTab,
    tool: ToolDescriptor,
    args: { [key: string]: JsonValue },
    signal: AbortSignal,
    report?: ReportStage,
  ): Promise<ProviderCallResult> {
    if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    if (!tool.documentId) throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
    const invocation = `agent-tabset-call:${crypto.randomUUID()}`;
    const target = { tabId: tab.tabId, documentIds: [tool.documentId] };
    const cancel = () => {
      void chrome.scripting
        .executeScript({
          target,
          world: 'MAIN',
          func: cancelNative,
          args: [invocation],
        })
        .catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    let settled = false;
    try {
      report?.('script');
      const results = await bounded(
        chrome.scripting.executeScript({
          target: { tabId: tab.tabId, documentIds: [tool.documentId] },
          world: 'MAIN',
          func: runNative,
          args: [
            {
              kind: 'call',
              generation: tool.id.split(':')[1] ?? '',
              invocation,
              deadline: Date.now() + 7500,
              name: tool.name,
              origin: tool.origin,
              arguments: args,
            },
          ],
        }),
        signal,
      );
      settled = true;
      const result = results[0];
      if (result?.documentId !== tool.documentId)
        throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
      report?.('decode');
      const native = parse(NativeCallSchema, result.result);
      if (!native.ok) {
        report?.(
          native.fault?.stage ?? 'native_lookup',
          native.fault?.exception,
        );
        throw new RuntimeFailure(native.code);
      }
      return native.value === null
        ? { status: 'navigation_triggered' }
        : { status: 'completed', value: native.value };
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!settled) cancel();
    }
  }
}

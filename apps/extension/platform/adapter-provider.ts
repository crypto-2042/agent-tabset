import { UserScriptWorlds } from './user-script-worlds.js';
import {
  adapterMatches,
  adapterPathMatches,
  applicableAdapterTools,
  parseAdapterPath,
  JsonValueSchema,
  parse,
  RuntimeFailure,
  safeError,
  matchAdapterRoute,
  NativeCallSchema,
  ToolDescriptorSchema,
} from '@agent-tabset/protocol';
import type {
  AdapterPackage,
  AdapterRecord,
  DiscoveryReason,
  ProviderIssue,
  JsonValue,
  RuntimeTab,
  TaskId,
  ToolDescriptor,
  ProviderCallResult,
} from '@agent-tabset/protocol';
import type { Task } from '@agent-tabset/domain';
import { requireOwnedTab } from '@agent-tabset/domain';
import type { AdapterRepository } from '../runtime/adapters.js';
import type { RuntimeRepository, BrowserWorkspace } from '../runtime/ports.js';
import type { ReportStage, WebMcpProvider } from '../runtime/webmcp.js';

export async function userScriptsAvailable(): Promise<boolean> {
  try {
    await chrome.userScripts.getScripts();
    return true;
  } catch {
    return false;
  }
}

type AdapterCall = {
  name: string;
  arguments: { [key: string]: JsonValue };
};

type AdapterPageScope = {
  origin: string;
  pathname?: string;
  hash?: string;
  pathPattern?: string;
  route?: string;
  declared?: string[];
};

// Fixed wrapper around the explicitly installed source. Only userScripts receives
// this code; neither scripting.executeScript nor the Gateway accepts source.
export function adapterProgram(
  source: string,
  call: AdapterCall,
  invocation = 'agent-tabset-call',
  deadline = Date.now() + 7000,
  scope?: AdapterPageScope,
): string {
  return `(async () => {
    const invocation = ${JSON.stringify(invocation)};
    const deadline = ${JSON.stringify(deadline)};
    if (globalThis[invocation] === true || Date.now() >= deadline) return { ok: false, code: 'REQUEST_CANCELLED' };
    const scope = ${JSON.stringify(scope ?? null)};
    const inScope = () => !scope || (
      location.origin === scope.origin &&
      (scope.pathname === undefined || location.pathname === scope.pathname) &&
      (scope.hash === undefined || location.hash === scope.hash) &&
      (!scope.route || (${matchAdapterRoute.toString()})(scope.route,location.pathname,location.hash)) &&
      (!scope.pathPattern || (${adapterPathMatches.toString()})(scope.pathPattern, location.pathname, location.hash))
    );
    if (!inScope()) return { ok: false, code: 'WEBMCP_TOOL_NOT_FOUND' };
    const controller = new AbortController();
    globalThis[invocation] = controller;
    const tools = [];
    const toolManager = Object.freeze({ registerTool(tool) {
      if (tools.length >= 100 || (scope?.declared && !scope.declared.includes(tool?.name)) || typeof tool?.name !== 'string' || typeof tool.execute !== 'function' ||
          tools.some(other => other.name === tool.name)) throw new Error('Invalid tool registration');
      tools.push(tool);
    }});
    let stage = 'adapter_init';
    try {
      await (async (toolManager,defineTool,agentTabset) => {\n${source}\n})(toolManager,toolManager.registerTool,scope?.declared ? undefined : toolManager);
      const action = ${JSON.stringify(call)};
      const matches = tools.filter(tool => tool.name === action.name);
      if (matches.length !== 1) return { ok: false, code: 'WEBMCP_TOOL_NOT_FOUND' };
      const tool = matches[0];
      if (!inScope()) return { ok: false, code: 'WEBMCP_TOOL_NOT_FOUND' };
      if (controller.signal.aborted || Date.now() >= deadline) return { ok: false, code: 'REQUEST_CANCELLED' };
      stage = 'callback';
      return { ok: true, value: await tool.execute(action.arguments, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]) }) };
    } catch (error) {
      let exception = 'Unknown';
      try {
        if (error instanceof Error) {
          const name = error.name;
          if (typeof name === 'string' && name.length <= 20) exception = name;
        }
      } catch {}
      return { ok: false, code: 'WEBMCP_EXECUTION_FAILED', fault: { stage, exception } };
    }
    finally { delete globalThis[invocation]; }
  })()`;
}

async function bounded<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      finish();
      reject(new RuntimeFailure('REQUEST_CANCELLED'));
    };
    const timer = setTimeout(() => {
      finish();
      reject(new RuntimeFailure('REQUEST_TIMEOUT'));
    }, 7500);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        finish();
        resolve(value);
      },
      () => {
        finish();
        reject(new RuntimeFailure('WEBMCP_EXECUTION_FAILED'));
      },
    );
  });
}

const encoder = new TextEncoder();

export class AdapterWebMcpProvider implements WebMcpProvider {
  private readonly worlds = new UserScriptWorlds();
  constructor(
    private readonly native: WebMcpProvider,
    private readonly adapters: AdapterRepository,
    private readonly repository: RuntimeRepository,
    private readonly browser: BrowserWorkspace,
  ) {}

  private async guard(
    taskId: TaskId,
    tab: RuntimeTab,
    revision: string,
    toolName?: string,
  ): Promise<{ record: AdapterRecord; pack: AdapterPackage; url: URL }> {
    const [tasks, session, liveTabs, records, scriptsEnabled] =
      await Promise.all([
        this.repository.loadTasks(),
        this.repository.loadSession(),
        this.browser.list(),
        this.adapters.records(),
        userScriptsAvailable(),
      ]);
    const task = tasks.find((item) => item.id === taskId);
    if (!task) throw new RuntimeFailure('TASK_NOT_FOUND');
    const domain: Task = {
      id: task.id,
      title: task.title,
      ...(task.description !== undefined
        ? { description: task.description }
        : {}),
      ...(task.plan !== undefined ? { plan: task.plan } : {}),
      ownerConnectionId: task.owner.connectionId,
      state:
        task.state.status === 'FAILED'
          ? { status: 'FAILED' as const, reason: 'RUNTIME_ERROR' }
          : task.state,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
    const member = session.tabs.find((item) => item.tabId === tab.tabId);
    requireOwnedTab(domain, task.owner.connectionId, member);
    const live = liveTabs.find((item) => item.tabId === tab.tabId);
    if (!live?.url || live.groupId !== member?.groupId)
      throw new RuntimeFailure('TAB_NOT_OWNED');
    const record = records.find((item) => item.revision === revision);
    const exactScope = record?.manifest.schemaVersion !== 1;
    if (live.url !== tab.url && !exactScope)
      throw new RuntimeFailure('TAB_NOT_OWNED');
    const matchesRecord =
      record?.enabled &&
      (exactScope || adapterMatches(record.manifest, live.url));
    const [permitted, verified] = await Promise.all([
      this.browser.hasPermission(live.url),
      matchesRecord
        ? this.adapters.verified(record).then(
            (pack) => ({ ok: true as const, pack }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        : Promise.resolve(undefined),
    ]);
    if (!permitted) throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
    if (!matchesRecord || !verified)
      throw new RuntimeFailure('ADAPTER_NOT_AVAILABLE');
    if (!verified.ok) throw verified.error;
    if (!scriptsEnabled) throw new RuntimeFailure('USER_SCRIPTS_UNAVAILABLE');
    const url = new URL(live.url);
    if (exactScope) {
      const applicable = applicableAdapterTools(verified.pack.manifest, url);
      if (
        live.url !== tab.url ||
        (toolName
          ? !applicable.some((tool) => tool.name === toolName)
          : !applicable.length)
      )
        throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
    }
    return { record, pack: verified.pack, url };
  }
  private async document(
    tab: RuntimeTab,
    signal: AbortSignal,
  ): Promise<string> {
    const results = await bounded(
      chrome.scripting.executeScript({
        target: { tabId: tab.tabId, frameIds: [0] },
        world: 'ISOLATED',
        func: () => location.href,
      }),
      signal,
    );
    const result = results[0];
    if (
      !result?.documentId ||
      result.frameId !== 0 ||
      result.result !== tab.url
    )
      throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
    return result.documentId;
  }
  private async run(
    taskId: TaskId,
    tab: RuntimeTab,
    record: AdapterRecord,
    documentId: string,
    signal: AbortSignal,
    call: AdapterCall,
    report?: ReportStage,
  ): Promise<unknown> {
    const worldId = `adapter-${record.revision}`;
    const invocation = `agent-tabset-call:${crypto.randomUUID()}`;
    const deadline = Date.now() + 7000;
    const target = { tabId: tab.tabId, documentIds: [documentId] };
    const cancel = () => {
      void chrome.userScripts
        .execute({
          target,
          world: 'USER_SCRIPT',
          worldId,
          js: [
            {
              code: `(() => { const key = ${JSON.stringify(invocation)}; const value = globalThis[key]; if (value instanceof AbortController) value.abort(); else globalThis[key] = true; })()`,
            },
          ],
        })
        .catch(() => {});
    };
    let launched = false;
    let settled = false;
    await this.worlds.acquire(worldId);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const { pack, url } = await this.guard(
        taskId,
        tab,
        record.revision,
        call.name,
      );
      let scope: AdapterPageScope | undefined;
      if (pack.manifest.schemaVersion !== 1) {
        scope = {
          origin: pack.manifest.origin,
          pathname: url.pathname,
          hash: url.hash,
        };
        if (pack.manifest.schemaVersion === 3)
          scope.declared = pack.manifest.tools.map((t) => t.name);
        const path = pack.manifest.tools.find(
          (t) => t.name === call.name,
        )?.pathMatches;
        if (path !== undefined) {
          if (pack.manifest.schemaVersion === 3) scope.route = path;
          else {
            const pattern = parseAdapterPath(path);
            if (!pattern) throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
            scope.pathPattern = pattern;
          }
        }
      }
      if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
      report?.('script');
      launched = true;
      const results = await bounded(
        chrome.userScripts.execute({
          target: { tabId: tab.tabId, documentIds: [documentId] },
          world: 'USER_SCRIPT',
          worldId,
          js: [
            {
              code: adapterProgram(
                pack.source,
                call,
                invocation,
                deadline,
                scope,
              ),
            },
          ],
        }),
        signal,
      );
      settled = true;
      const result = results[0];
      if (
        results.length !== 1 ||
        result?.documentId !== documentId ||
        result.frameId !== 0 ||
        result.error
      )
        throw new RuntimeFailure('WEBMCP_EXECUTION_FAILED');
      report?.('recheck');
      const [, currentDocumentId] = await Promise.all([
        this.guard(taskId, tab, record.revision, call.name),
        this.document(tab, signal),
      ]);
      if (currentDocumentId !== documentId)
        throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
      report?.('decode');
      const value = parse(JsonValueSchema, result.result);
      if (encoder.encode(JSON.stringify(value)).byteLength > 256 * 1024)
        throw new RuntimeFailure('WEBMCP_EXECUTION_FAILED');
      return value;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (launched && !settled) cancel();
      // No persistent registrations. Cleanup affects configuration, not already-run code.
      await this.worlds.release(worldId);
    }
  }
  async discover(
    taskId: TaskId,
    tab: RuntimeTab,
    signal: AbortSignal,
    report?: (issue: ProviderIssue) => void,
  ): Promise<ToolDescriptor[]> {
    const tools: ToolDescriptor[] = [];
    const issues: ProviderIssue[] = [];
    const localFailure = (error: unknown, record?: AdapterRecord) => {
      if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
      const code = safeError(error).code;
      if (
        ![
          'USER_SCRIPTS_UNAVAILABLE',
          'ADAPTER_INTEGRITY_FAILED',
          'ADAPTER_NOT_AVAILABLE',
          'WEBMCP_EXECUTION_FAILED',
          'INVALID_ARGUMENT',
          'REQUEST_TIMEOUT',
        ].includes(code)
      )
        throw error;
      issues.push(
        record
          ? { source: 'adapter', adapterId: record.manifest.id, code }
          : { source: 'native', code },
      );
    };
    try {
      tools.push(...(await this.native.discover(taskId, tab, signal)));
    } catch (error) {
      if (!(
        error instanceof RuntimeFailure && error.code === 'WEBMCP_UNAVAILABLE'
      ))
        localFailure(error);
    }
    if (!tab.url) throw new RuntimeFailure('UNSUPPORTED_URL');
    const url = new URL(tab.url);
    let documentId: string | undefined;
    const records = await this.adapters.records().catch((error: unknown) => {
      if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
      if (
        error instanceof RuntimeFailure &&
        error.code !== 'ADAPTER_INTEGRITY_FAILED'
      )
        throw error;
      if (!tools.length) throw new RuntimeFailure('ADAPTER_INTEGRITY_FAILED');
      issues.push({ source: 'adapter', code: 'ADAPTER_INTEGRITY_FAILED' });
      return [];
    });
    for (const record of records) {
      if (!record.enabled) continue;
      const declarations = applicableAdapterTools(record.manifest, url);
      if (!declarations.length) continue;
      documentId ??= await this.document(tab, signal);
      if (tools.some((t) => t.documentId && t.documentId !== documentId))
        throw new RuntimeFailure('WEBMCP_TOOL_NOT_FOUND');
      try {
        const { record: verified } = await this.guard(
          taskId,
          tab,
          record.revision,
        );
        if (
          verified.manifest.id !== record.manifest.id ||
          record.packageDigest !== verified.packageDigest
        )
          throw new RuntimeFailure('ADAPTER_INTEGRITY_FAILED');
      } catch (error) {
        localFailure(error, record);
        continue;
      }
      // Discovery reads the reviewed contract only. No user script runs here.
      for (const declared of declarations) {
        const metadata = 'inputSchema' in declared ? declared : undefined;
        tools.push(
          parse(ToolDescriptorSchema, {
            name: declared.name,
            description: declared.description ?? declared.name,
            ...(metadata?.title ? { title: metadata.title } : {}),
            inputSchema: metadata?.inputSchema ?? { type: 'object' },
            ...(metadata?.outputSchema
              ? { outputSchema: metadata.outputSchema }
              : {}),
            annotations: {
              readOnlyHint: declared.risk === 'READ',
              consequentialHint: declared.risk === 'CONSEQUENTIAL',
              untrustedContentHint: true,
              ...(metadata?.annotations?.debugging ? { debugging: true } : {}),
            },
            id: `adapter:${record.revision}:${crypto.randomUUID()}:${declared.risk}`,
            taskId,
            tabId: tab.tabId,
            documentId,
            origin: url.origin,
            source: 'adapter',
            adapterId: record.manifest.id,
            adapterRevision: record.revision,
            packageDigest: record.packageDigest,
            discoveredAt: Date.now(),
          }),
        );
      }
    }
    if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    if (!tools.length && issues[0]) throw new RuntimeFailure(issues[0].code);
    for (const issue of issues) report?.(issue);
    return tools;
  }
  // Explain an empty discovery without executing Adapter source: matching records
  // are configuration, and the native probe only checks for the context object.
  async explainEmpty(
    tab: RuntimeTab,
    signal: AbortSignal,
  ): Promise<DiscoveryReason> {
    const url = tab.url;
    const records = url
      ? (await this.adapters.records()).filter((record) =>
          adapterMatches(record.manifest, url),
        )
      : [];
    if (records.some((record) => record.enabled)) return 'NO_TOOLS';
    if (records.some((record) => !record.enabled)) return 'ADAPTER_DISABLED';
    return (
      (await this.native.explainEmpty?.(tab, signal)) ?? 'UNSUPPORTED_SITE'
    );
  }
  async execute(
    tab: RuntimeTab,
    tool: ToolDescriptor,
    args: { [key: string]: JsonValue },
    signal: AbortSignal,
    report?: ReportStage,
  ): Promise<ProviderCallResult> {
    if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    if (tool.source === 'native')
      return this.native.execute(tab, tool, args, signal, report);
    const { record } = await this.guard(
      tool.taskId,
      tab,
      tool.adapterRevision,
      tool.name,
    );
    if (
      record.manifest.id !== tool.adapterId ||
      record.packageDigest !== tool.packageDigest ||
      !tool.documentId
    )
      throw new RuntimeFailure('ADAPTER_NOT_AVAILABLE');
    const declared = record.manifest.tools.find(
      (item) => item.name === tool.name,
    );
    if (!declared) throw new RuntimeFailure('ADAPTER_NOT_AVAILABLE');
    const result = parse(
      NativeCallSchema,
      await this.run(
        tool.taskId,
        tab,
        record,
        tool.documentId,
        signal,
        {
          name: tool.name,
          arguments: args,
        },
        report,
      ),
    );
    if (!result.ok) {
      report?.(result.fault?.stage ?? 'adapter_init', result.fault?.exception);
      throw new RuntimeFailure(result.code);
    }
    return { status: 'completed', value: result.value };
  }
}

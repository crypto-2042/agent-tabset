import type {
  CallFailure,
  DiscoveryReason,
  ProviderIssue,
  JsonValue,
  RuntimeTab,
  TaskId,
  ToolDescriptor,
  ProviderCallResult,
} from '@agent-tabset/protocol';
export type ReportStage = (
  stage: CallFailure['stage'],
  exception?: CallFailure['exception'],
) => void;
export interface WebMcpProvider {
  discover(
    taskId: TaskId,
    tab: RuntimeTab,
    signal: AbortSignal,
    report?: (issue: ProviderIssue) => void,
  ): Promise<ToolDescriptor[]>;
  // Called only when discovery returned no tools, to explain why. Providers that
  // cannot distinguish the cases omit it and the runtime reports NO_TOOLS.
  explainEmpty?(tab: RuntimeTab, signal: AbortSignal): Promise<DiscoveryReason>;
  execute(
    tab: RuntimeTab,
    tool: ToolDescriptor,
    args: { [key: string]: JsonValue },
    signal: AbortSignal,
    report?: ReportStage,
  ): Promise<ProviderCallResult>;
}

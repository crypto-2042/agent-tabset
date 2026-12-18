import { parse, TraceEventSchema } from '@agent-tabset/protocol';
import type { TaskDto, TraceEvent } from '@agent-tabset/protocol';
import type { ActivityLog } from './ports.js';

export class TaskActivity {
  constructor(private readonly activity: ActivityLog) {}
  record(
    type: TraceEvent['type'],
    taskId?: TaskDto['id'],
    tabId?: number,
    toolId?: TraceEvent['toolId'],
    details: Pick<
      TraceEvent,
      | 'actor'
      | 'connectionId'
      | 'adapterId'
      | 'risk'
      | 'durationMs'
      | 'providerMs'
      | 'tabWaitMs'
      | 'code'
      | 'failure'
      | 'callId'
      | 'toolName'
      | 'origin'
      | 'pageTitle'
      | 'toolCount'
      | 'discoveryReason'
      | 'navigationPending'
      | 'status'
      | 'argEntries'
    > = {},
  ): Promise<void> {
    return this.activity.append(
      parse(TraceEventSchema, {
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        ...details,
        type,
        ...(taskId ? { taskId } : {}),
        ...(tabId === undefined ? {} : { tabId }),
        ...(toolId ? { toolId } : {}),
      }),
    );
  }
}

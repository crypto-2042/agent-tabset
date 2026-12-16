import type { Task } from '@agent-tabset/domain';
import {
  OriginSchema,
  protocolError,
  safeParse,
  TitleSchema,
} from '@agent-tabset/protocol';
import type { TaskDto } from '@agent-tabset/protocol';

export function safeOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = safeParse(OriginSchema, new URL(url).origin);
    return parsed.success ? parsed.output : undefined;
  } catch {
    return undefined;
  }
}

export function safePageTitle(
  title: string | undefined,
  url?: string,
): string | undefined {
  if (!title) return undefined;
  const compact = title.replace(/\s+/g, ' ').trim();
  if (!compact || compact === url) return undefined;
  // Chrome briefly uses the raw URL as a loading tab's title; never store raw URLs.
  if (/^https?:\/\//i.test(compact)) return undefined;
  const parsed = safeParse(TitleSchema, compact.slice(0, 120));
  return parsed.success ? parsed.output : undefined;
}

export function domain(task: TaskDto): Task {
  return {
    id: task.id,
    title: task.title,
    ...(task.description !== undefined
      ? { description: task.description }
      : {}),
    ...(task.plan !== undefined ? { plan: task.plan } : {}),
    ownerConnectionId: task.owner.connectionId,
    state:
      task.state.status === 'FAILED'
        ? { status: 'FAILED', reason: 'RUNTIME_ERROR' }
        : task.state,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}
export function project(previous: TaskDto, task: Task): TaskDto {
  const projected: TaskDto = {
    ...previous,
    state:
      task.state.status === 'FAILED'
        ? { status: 'FAILED', error: protocolError('INTERNAL_ERROR') }
        : task.state,
    updatedAt: task.updatedAt,
  };
  if (task.state.status !== 'CREATED' && task.state.status !== 'RUNNING')
    delete projected.nextStep;
  return projected;
}

import * as v from 'valibot';
import { parse, safeParse } from 'valibot';
import {
  ErrorCodeSchema,
  ErrorContextSchema,
  ProtocolErrorSchema,
  protocolError,
} from './errors.js';
import { TaskSchema, TaskStateSchema } from './models.js';
import type { TaskDto } from './models.js';

// Only errors whose message or recovery action changed need a legacy entry.
const legacyErrors = new Map<string, readonly [string, string]>([
  [
    'OPERATION_UNAVAILABLE',
    [
      'Operation metadata is unavailable. Do not replay an uncertain call.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'OPERATION_NOT_FOUND',
    [
      'No matching operation was found for this task and connection. Do not replay an uncertain call.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'OPERATION_CONFLICT',
    [
      'The operation identifier is already bound to another call. No new invocation was dispatched.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'OPERATION_LIMIT',
    [
      'Retained operation metadata capacity is full. Review capacity; do not drop the identifier to replay a call.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'ATTENTION_UNAVAILABLE',
    [
      'Agent suggestions are unavailable. No task or approval state was changed.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'ATTENTION_NOT_FOUND',
    ['No matching suggestion was found for this connection.', 'INSPECT_ERROR'],
  ],
  [
    'GATEWAY_DISCOVERY_FAILED',
    [
      'No Gateway answered on the pairing port. Start the Gateway, then retry; importing a configuration file also works.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'GATEWAY_EXTENSION_MISMATCH',
    [
      'That Gateway is configured for a different extension. Run init again for this extension, or remove its configuration.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'PAIRING_OFFER_EXPIRED',
    [
      'The pairing offer expired or was already used. Find the Gateway again.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'TASK_NOT_OWNED',
    ['The task does not belong to this connection.', 'USER_TRANSFER_TASK'],
  ],
  ['TASK_ARCHIVED', ['The task is archived.', 'INSPECT_ERROR']],
  [
    'WORKSPACE_SNAPSHOT_REQUIRED',
    ['Save a workspace snapshot before restoring it.', 'INSPECT_ERROR'],
  ],
  [
    'WORKSPACE_NOT_EMPTY',
    ['The task already has an attached workspace.', 'INSPECT_ERROR'],
  ],
  [
    'RECOVERY_INCOMPLETE',
    [
      'Recovery was incomplete. Inspect the remaining browser tabs before retrying.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'WORKSPACE_RESTORE_REQUIRED',
    [
      'Restore an owned workspace before resuming this task.',
      'USER_RESTORE_WORKSPACE',
    ],
  ],
  [
    'APPROVAL_NOT_FOUND',
    [
      'No approval for this task and connection was found.',
      'REVIEW_NEW_APPROVAL',
    ],
  ],
  [
    'APPROVAL_PENDING',
    [
      'The approval is waiting for a human decision. Query its status without creating a new request.',
      'WAIT_FOR_USER',
    ],
  ],
  [
    'APPROVAL_UNAVAILABLE',
    [
      'Approval handling is unavailable. Ask the user to inspect the extension.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'APPROVAL_DECISION_CONFLICT',
    [
      'A different decision is already recorded. Review the current approval state.',
      'INSPECT_ERROR',
    ],
  ],
  [
    'APPROVAL_INVALID',
    [
      'The approval does not authorize this operation. Request a new review.',
      'REVIEW_NEW_APPROVAL',
    ],
  ],
  ['APPROVAL_DENIED', ['The user denied this operation.', 'DO_NOT_RETRY']],
  [
    'APPROVAL_EXPIRED',
    [
      'The approval expired or was invalidated. Request a new review.',
      'REVIEW_NEW_APPROVAL',
    ],
  ],
  [
    'APPROVAL_CONSUMED',
    [
      'The approval has already been consumed. Do not retry this operation automatically.',
      'DO_NOT_RETRY',
    ],
  ],
  [
    'APPROVAL_LIMIT',
    [
      'Too many pending approvals. Resolve existing requests first.',
      'INSPECT_ERROR',
    ],
  ],
  ['APPROVAL_REQUIRED', ['User approval is required.', 'REQUEST_APPROVAL']],
  [
    'GATEWAY_REVIEW_REQUIRED',
    [
      'Multiple stored Gateways require an explicit user choice in the Side Panel before pairing can continue.',
      'WAIT_FOR_USER',
    ],
  ],
]);

const legacyTaskSchema = v.strictObject({
  ...TaskSchema.entries,
  plan: v.exactOptional(
    v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
      v.maxLength(10),
    ),
  ),
  state: v.union([
    TaskStateSchema,
    v.strictObject({ status: v.literal('ARCHIVED') }),
    v.strictObject({
      status: v.literal('PAUSED'),
      reason: v.literal('OWNERSHIP_REVIEW_REQUIRED'),
    }),
    v.strictObject({
      status: v.literal('FAILED'),
      error: v.pipe(
        v.strictObject({
          code: v.string(),
          message: v.string(),
          nextAction: v.exactOptional(v.string()),
          context: v.exactOptional(ErrorContextSchema),
        }),
        v.check(({ code, message, nextAction }) => {
          const prior = legacyErrors.get(code);
          return (
            !!prior &&
            message === prior[0] &&
            (nextAction === undefined || nextAction === prior[1])
          );
        }),
      ),
    }),
  ]),
});

const legacyTaskStoreSchema = v.pipe(
  v.strictObject({
    version: v.picklist([1, 2]),
    tasks: v.pipe(v.array(legacyTaskSchema), v.maxLength(1000)),
  }),
  v.check(
    ({ version, tasks }) =>
      version === 2 ||
      tasks.every(
        ({ state }) =>
          state.status !== 'PAUSED' ||
          state.reason !== 'OWNERSHIP_REVIEW_REQUIRED',
      ),
  ),
  v.check(
    ({ tasks }) => new Set(tasks.map(({ id }) => id)).size === tasks.length,
  ),
);

export function normalizeLegacyTaskStore(stored: unknown) {
  const { tasks } = parse(legacyTaskStoreSchema, stored);
  return tasks.flatMap((task): TaskDto[] => {
    const { state, plan, ...fields } = task;
    if (state.status === 'ARCHIVED') return [];
    const normalizedPlan = plan?.filter((step) => step.trim().length > 0);
    let normalizedState: TaskDto['state'];
    if (state.status === 'FAILED') {
      const current = safeParse(ProtocolErrorSchema, state.error);
      const code = safeParse(ErrorCodeSchema, state.error.code);
      normalizedState = {
        status: 'FAILED',
        error: current.success
          ? current.output
          : protocolError(code.success ? code.output : 'INTERNAL_ERROR'),
      };
    } else if (state.status === 'PAUSED') {
      normalizedState = {
        status: 'PAUSED',
        reason:
          state.reason === 'OWNERSHIP_REVIEW_REQUIRED'
            ? 'GATEWAY_DISCONNECTED'
            : state.reason,
      };
    } else {
      normalizedState = state;
    }
    return [
      {
        ...fields,
        state: normalizedState,
        ...(normalizedPlan ? { plan: normalizedPlan } : {}),
      },
    ];
  });
}

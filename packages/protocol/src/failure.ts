import { DomainError } from '@agent-tabset/domain';
import { safeParse } from 'valibot';
import {
  ErrorCodeSchema,
  ErrorContextSchema,
  protocolError,
} from './errors.js';
import type { ErrorCode, ProtocolError, ErrorContext } from './errors.js';

export class RuntimeFailure extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly context?: ErrorContext,
  ) {
    super(code);
    this.name = 'RuntimeFailure';
  }
}
export function safeError(error: unknown): ProtocolError {
  if (error instanceof RuntimeFailure) {
    if (!error.context) return protocolError(error.code);
    const context = safeParse(ErrorContextSchema, error.context);
    return context.success
      ? { ...protocolError(error.code), context: context.output }
      : protocolError('INTERNAL_ERROR');
  }
  if (error instanceof DomainError) {
    const parsed = safeParse(ErrorCodeSchema, error.code);
    return protocolError(parsed.success ? parsed.output : 'INVALID_ARGUMENT');
  }
  return protocolError('INTERNAL_ERROR');
}

export type DomainErrorCode =
  | 'TASK_NOT_FOUND'
  | 'TASK_NOT_OWNED'
  | 'TASK_NOT_RUNNING'
  | 'TASK_PAUSED'
  | 'TASK_COMPLETED'
  | 'TASK_FAILED'
  | 'INVALID_TASK_TRANSITION'
  | 'TAB_NOT_FOUND'
  | 'TAB_NOT_OWNED'
  | 'INVALID_ARGUMENT';

export class DomainError extends Error {
  constructor(readonly code: DomainErrorCode) {
    super(code);
    this.name = 'DomainError';
  }
}

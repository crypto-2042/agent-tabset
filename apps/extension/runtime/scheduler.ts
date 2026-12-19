import { RuntimeFailure } from '@agent-tabset/protocol';

export const PROVIDER_LIMITS = {
  active: 8,
  activePerPeer: 2,
  outstanding: 32,
  outstandingPerPeer: 8,
  outstandingPerTask: 4,
} as const;
export const RUNTIME_LIMITS = {
  outstanding: 128,
  perPeer: 32,
  perTask: 16,
  controls: 16,
  controlsPerPeer: 4,
} as const;
interface Job {
  peer: string;
  task: string;
  foreground: boolean;
  start: () => void;
  cancel: () => void;
}
// Prefer a different ready peer after each dispatch. Preserve order within each task.
export class ProviderScheduler {
  private lastPeer: string | undefined;
  private readonly queued: Job[] = [];
  private readonly running = new Set<Job>();
  run<T>(
    peer: string,
    task: string,
    signal: AbortSignal,
    operation: () => Promise<T>,
    foreground = false,
  ): Promise<T> {
    if (signal.aborted)
      return Promise.reject(new RuntimeFailure('REQUEST_CANCELLED'));
    const outstanding = [...this.running, ...this.queued];
    if (
      outstanding.length >= PROVIDER_LIMITS.outstanding ||
      outstanding.filter((job) => job.peer === peer).length >=
        PROVIDER_LIMITS.outstandingPerPeer ||
      outstanding.filter((job) => job.task === task).length >=
        PROVIDER_LIMITS.outstandingPerTask
    )
      return Promise.reject(new RuntimeFailure('RESOURCE_LIMIT'));
    return new Promise<T>((resolve, reject) => {
      const job: Job = {
        peer,
        task,
        foreground,
        start: () => {
          signal.removeEventListener('abort', job.cancel);
          this.running.add(job);
          void Promise.resolve()
            .then(() => {
              if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
              return operation();
            })
            .then(resolve, reject)
            .finally(() => {
              this.running.delete(job);
              this.drain();
            });
        },
        cancel: () => {
          const index = this.queued.indexOf(job);
          if (index < 0) return;
          this.queued.splice(index, 1);
          signal.removeEventListener('abort', job.cancel);
          reject(new RuntimeFailure('REQUEST_CANCELLED'));
          this.drain();
        },
      };
      this.queued.push(job);
      signal.addEventListener('abort', job.cancel, { once: true });
      this.drain();
    });
  }
  private drain(): void {
    while (this.running.size < PROVIDER_LIMITS.active) {
      // Only the head of each task may compete for a slot.
      const eligible = (job: Job) =>
        this.queued.find((candidate) => candidate.task === job.task) === job &&
        (!job.foreground ||
          ![...this.running].some((active) => active.foreground)) &&
        ![...this.running].some((active) => active.task === job.task) &&
        [...this.running].filter((active) => active.peer === job.peer).length <
          PROVIDER_LIMITS.activePerPeer;
      let index = this.queued.findIndex(
        (job) => job.peer !== this.lastPeer && eligible(job),
      );
      if (index < 0) index = this.queued.findIndex(eligible);
      if (index < 0) return;
      const job = this.queued.splice(index, 1)[0];
      if (job) {
        this.lastPeer = job.peer;
        job.start();
      }
    }
  }
}

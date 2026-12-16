// Share concurrent readers only while their view version is unchanged.
export class VersionedRead<T> {
  private revision = 0;
  private flight: { revision: number; promise: Promise<T> } | undefined;
  constructor(private readonly load: () => Promise<T>) {}
  invalidate(): void {
    this.revision++;
  }
  read(): Promise<T> {
    if (this.flight?.revision === this.revision) return this.flight.promise;
    const flight = {
      revision: this.revision,
      promise: Promise.resolve().then(this.load),
    };
    this.flight = flight;
    void flight.promise
      .finally(() => {
        if (this.flight === flight) this.flight = undefined;
      })
      .catch(() => {});
    return flight.promise;
  }
}

import type { PanelSection } from '@agent-tabset/protocol';
export const PANEL_RECOVERY_MS = 15_000;
export class PanelRefresh {
  private readonly dirty = new Set<PanelSection>();
  private running: Promise<void> | undefined;
  private stopped = false;
  constructor(
    private readonly read: (sections: PanelSection[]) => Promise<void>,
  ) {}
  request(
    sections: PanelSection[] = ['live', 'adapters', 'activity'],
  ): Promise<void> {
    if (this.stopped) return Promise.resolve();
    for (const section of sections) this.dirty.add(section);
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
      return this.dirty.size ? this.request([]) : undefined;
    });
    return this.running;
  }
  private async drain(): Promise<void> {
    while (!this.stopped && this.dirty.size) {
      const sections = [...this.dirty];
      this.dirty.clear();
      await this.read(sections);
    }
  }
  stop(): void {
    this.stopped = true;
    this.dirty.clear();
  }
}

import { PanelDirtySchema, parse } from '@agent-tabset/protocol';
import type { PanelSection } from '@agent-tabset/protocol';
import { isPanelSender } from './panel-pages.js';
export class PanelNotifications {
  private readonly ports = new Set<ReturnType<typeof chrome.runtime.connect>>();
  private readonly pending = new Set<PanelSection>();
  private readonly epoch = crypto.randomUUID();
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  connect(port: ReturnType<typeof chrome.runtime.connect>): void {
    if (
      port.name !== 'panel-updates' ||
      !isPanelSender(port.sender) ||
      this.ports.size >= 8
    ) {
      port.disconnect();
      return;
    }
    this.ports.add(port);
    port.onDisconnect.addListener(() => this.ports.delete(port));
    try {
      port.postMessage(
        parse(PanelDirtySchema, {
          type: 'panel.dirty',
          epoch: this.epoch,
          revision: this.revision,
          sections: ['live', 'adapters', 'activity'],
        }),
      );
    } catch {
      this.ports.delete(port);
    }
  }
  dirty(...sections: PanelSection[]): void {
    this.revision++;
    if (!this.ports.size) return;
    for (const section of sections) this.pending.add(section);
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const message = parse(PanelDirtySchema, {
        type: 'panel.dirty',
        epoch: this.epoch,
        revision: this.revision,
        sections: [...this.pending],
      });
      this.pending.clear();
      for (const port of this.ports) {
        try {
          port.postMessage(message);
        } catch {
          this.ports.delete(port);
        }
      }
    }, 25);
  }
}

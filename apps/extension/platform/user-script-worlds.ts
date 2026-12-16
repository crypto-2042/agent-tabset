interface World {
  users: number;
  pending: number;
  queue: Promise<unknown>;
}
// Configuration is extension-wide even though JS globals are document-local.
export class UserScriptWorlds {
  private readonly worlds = new Map<string, World>();
  private serial<T>(
    id: string,
    action: (world: World) => Promise<T>,
  ): Promise<T> {
    let world = this.worlds.get(id);
    if (!world) {
      world = { users: 0, pending: 0, queue: Promise.resolve() };
      this.worlds.set(id, world);
    }
    const entry = world;
    entry.pending++;
    const result = entry.queue.then(
      () => action(entry),
      () => action(entry),
    );
    entry.queue = result.catch(() => {});
    return result.finally(() => {
      entry.pending--;
      if (!entry.pending && !entry.users) this.worlds.delete(id);
    });
  }
  acquire(id: string): Promise<void> {
    return this.serial(id, async (world) => {
      if (!world.users)
        await chrome.userScripts.configureWorld({
          worldId: id,
          messaging: false,
          csp: "script-src 'none'; object-src 'none'",
        });
      world.users++;
    });
  }
  release(id: string): Promise<void> {
    return this.serial(id, async (world) => {
      world.users--;
      if (!world.users)
        await chrome.userScripts.resetWorldConfiguration(id).catch(() => {});
    });
  }
}

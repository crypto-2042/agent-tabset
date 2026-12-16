import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserScriptWorlds } from './user-script-worlds.js';
afterEach(() => vi.unstubAllGlobals());
describe('concurrent User Script world configuration', () => {
  it('keeps restrictive configuration until the last caller releases it', async () => {
    const configureWorld = vi.fn(() => Promise.resolve());
    const resetWorldConfiguration = vi.fn(() => Promise.resolve());
    vi.stubGlobal('chrome', {
      userScripts: { configureWorld, resetWorldConfiguration },
    });
    const worlds = new UserScriptWorlds();
    await Promise.all([worlds.acquire('revision'), worlds.acquire('revision')]);
    expect(configureWorld).toHaveBeenCalledTimes(1);
    expect(configureWorld).toHaveBeenCalledWith({
      worldId: 'revision',
      messaging: false,
      csp: "script-src 'none'; object-src 'none'",
    });
    await worlds.release('revision');
    expect(resetWorldConfiguration).not.toHaveBeenCalled();
    await worlds.release('revision');
    expect(resetWorldConfiguration).toHaveBeenCalledTimes(1);
  });
  it('serializes reset and a new acquisition so no caller executes with default policy', async () => {
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const configureWorld = vi.fn(() => Promise.resolve());
    const resetWorldConfiguration = vi.fn(() => blocked);
    vi.stubGlobal('chrome', {
      userScripts: { configureWorld, resetWorldConfiguration },
    });
    const worlds = new UserScriptWorlds();
    await worlds.acquire('revision');
    const released = worlds.release('revision');
    await vi.waitFor(() =>
      expect(resetWorldConfiguration).toHaveBeenCalledTimes(1),
    );
    const a = worlds.acquire('revision');
    const b = worlds.acquire('revision');
    expect(configureWorld).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([released, a, b]);
    expect(configureWorld).toHaveBeenCalledTimes(2);
    await worlds.release('revision');
    expect(resetWorldConfiguration).toHaveBeenCalledTimes(1);
    await worlds.release('revision');
    expect(resetWorldConfiguration).toHaveBeenCalledTimes(2);
  });
  it('does not retain a failed configuration as a usable world', async () => {
    const configureWorld = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      userScripts: {
        configureWorld,
        resetWorldConfiguration: () => Promise.resolve(),
      },
    });
    const worlds = new UserScriptWorlds();
    await expect(worlds.acquire('revision')).rejects.toThrow('unavailable');
    await worlds.acquire('revision');
    expect(configureWorld).toHaveBeenCalledTimes(2);
    await worlds.release('revision');
  });
});

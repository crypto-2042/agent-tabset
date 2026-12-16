import {
  OriginSchema,
  RuntimeFailure,
  safeParse,
  siteGrantFromPattern,
} from '@agent-tabset/protocol';

export const SITE_POPUP_PERMISSION = 'contentSettings';
const KEY = 'site-popup-patterns';

function isSitePattern(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (siteGrantFromPattern(value) !== undefined ||
      (/^https?:\/\/\[[0-9a-f:]+\]\/\*$/.test(value) &&
        safeParse(OriginSchema, value.slice(0, -2)).success))
  );
}

export class SitePopups {
  private queue: Promise<void> = Promise.resolve();

  allow(pattern: string): Promise<void> {
    return this.serial(async () => {
      if (!isSitePattern(pattern)) throw new RuntimeFailure('INVALID_ARGUMENT');
      const settings = chrome.contentSettings?.popups;
      if (
        !settings ||
        !(await chrome.permissions.contains({
          origins: [pattern],
          permissions: [SITE_POPUP_PERMISSION],
        }))
      )
        throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
      const patterns = await this.read();
      await settings.set({ primaryPattern: pattern, setting: 'allow' });
      if (!patterns.includes(pattern))
        await chrome.storage.local.set({ [KEY]: [...patterns, pattern] });
    });
  }

  reconcile(removed?: string): Promise<void> {
    return this.serial(async () => {
      const settings = chrome.contentSettings?.popups;
      const enabled =
        settings &&
        (await chrome.permissions.contains({
          permissions: [SITE_POPUP_PERMISSION],
        }));
      const patterns = await this.read().catch(async (error: unknown) => {
        if (enabled) await settings.clear({});
        throw error;
      });
      const surviving: string[] = [];
      if (enabled) {
        for (const pattern of patterns) {
          if (
            pattern !== removed &&
            (await chrome.permissions.contains({ origins: [pattern] }))
          )
            surviving.push(pattern);
        }
      }
      if (surviving.length !== patterns.length)
        await chrome.storage.local.set({ [KEY]: surviving });
      if (!enabled) return;
      // Chrome only exposes clear for the whole set of popup rules this extension owns.
      await settings.clear({});
      for (const primaryPattern of surviving)
        await settings.set({ primaryPattern, setting: 'allow' });
    });
  }

  private async read(): Promise<string[]> {
    const stored: unknown = (await chrome.storage.local.get(KEY))[KEY];
    if (stored === undefined) return [];
    if (!Array.isArray(stored)) throw new RuntimeFailure('INTERNAL_ERROR');
    const patterns: unknown[] = stored;
    if (!patterns.every(isSitePattern))
      throw new RuntimeFailure('INTERNAL_ERROR');
    return patterns;
  }

  private serial(action: () => Promise<void>): Promise<void> {
    const next = this.queue.then(action);
    this.queue = next.catch(() => {});
    return next;
  }
}

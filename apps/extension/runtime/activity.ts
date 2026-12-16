import {
  MAX_TRACE_EVENTS,
  parse,
  RuntimeFailure,
  safeParse,
  TraceEventSchema,
  TraceListSchema,
} from '@agent-tabset/protocol';
import type { TraceEvent } from '@agent-tabset/protocol';
import type { ActivityLog } from './ports.js';

export class IndexedDbActivity implements ActivityLog {
  constructor(private readonly changed: () => void = () => {}) {}
  private database: Promise<IDBDatabase> | undefined;
  private open(): Promise<IDBDatabase> {
    this.database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('agent-tabset', 2);
      request.onupgradeneeded = (event) => {
        if (event.oldVersion === 0) {
          request.result.createObjectStore('activity', { autoIncrement: true });
          return;
        }
        if (!request.transaction) throw new RuntimeFailure('INTERNAL_ERROR');
        const cursorRequest = request.transaction
          .objectStore('activity')
          .openCursor();
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) return;
          const previous = safeParse(TraceEventSchema, cursor.value);
          if (!previous.success) cursor.delete();
          else if (previous.output.argEntries) {
            delete previous.output.argEntries;
            cursor.update(previous.output);
          }
          cursor.continue();
        };
      };
      request.onerror = () => {
        this.database = undefined;
        reject(new RuntimeFailure('INTERNAL_ERROR'));
      };
      request.onsuccess = () => {
        const database = request.result;
        database.onclose = () => {
          this.database = undefined;
        };
        database.onversionchange = () => {
          database.close();
          this.database = undefined;
        };
        resolve(database);
      };
    });
    return this.database;
  }
  async append(event: TraceEvent): Promise<void> {
    const database = await this.open();
    const value = parse(TraceEventSchema, event);
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('activity', 'readwrite');
      const store = transaction.objectStore('activity');
      store.add(value);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const key of keys.result.slice(
          0,
          Math.max(0, keys.result.length - MAX_TRACE_EVENTS),
        ))
          store.delete(key);
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = transaction.onabort = () =>
        reject(new RuntimeFailure('INTERNAL_ERROR'));
    });
    this.changed();
  }
  async list(): Promise<TraceEvent[]> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const request = database
        .transaction('activity', 'readonly')
        .objectStore('activity')
        .getAll();
      request.onerror = () => reject(new RuntimeFailure('INTERNAL_ERROR'));
      request.onsuccess = () => {
        try {
          const value: unknown = request.result;
          if (!Array.isArray(value)) throw new RuntimeFailure('INTERNAL_ERROR');
          // Activity is a non-authoritative debugging log. Skip obsolete event shapes
          // retained from earlier extension versions (e.g. removed approval traces)
          // instead of failing panel commands after an in-place upgrade.
          const events: TraceEvent[] = [];
          for (const item of value) {
            const parsed = safeParse(TraceEventSchema, item);
            if (parsed.success) events.push(parsed.output);
          }
          resolve(parse(TraceListSchema, events.slice(-MAX_TRACE_EVENTS)));
        } catch {
          reject(new RuntimeFailure('INTERNAL_ERROR'));
        }
      };
    });
  }
}

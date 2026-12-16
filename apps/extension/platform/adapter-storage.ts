import { RuntimeFailure } from '@agent-tabset/protocol';
import type { AdapterStorage } from '../runtime/adapters.js';

export class ChromeAdapterStorage implements AdapterStorage {
  private db: Promise<IDBDatabase> | undefined;
  async metadata(): Promise<unknown> {
    return (await chrome.storage.local.get('adapters'))['adapters'];
  }
  async saveMetadata(value: unknown): Promise<void> {
    await chrome.storage.local.set({ adapters: value });
  }
  private database(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('agent-tabset-adapters', 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore('sources');
      request.onsuccess = () => {
        const database = request.result;
        database.onclose = () => {
          this.db = undefined;
        };
        database.onversionchange = () => {
          database.close();
          this.db = undefined;
        };
        resolve(database);
      };
      request.onerror = () => {
        this.db = undefined;
        reject(new RuntimeFailure('INTERNAL_ERROR'));
      };
    });
    return this.db;
  }
  private async transaction<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore, done: (value: T) => void) => void,
  ): Promise<T> {
    const database = await this.database();
    return new Promise((resolve, reject) => {
      const tx = database.transaction('sources', mode);
      let result: T;
      operation(tx.objectStore('sources'), (value) => {
        result = value;
      });
      tx.oncomplete = () => resolve(result);
      tx.onerror = tx.onabort = () =>
        reject(new RuntimeFailure('INTERNAL_ERROR'));
    });
  }
  source(revision: string): Promise<unknown> {
    return this.transaction('readonly', (store, done) => {
      const request = store.get(revision);
      request.onsuccess = () => {
        const value: unknown = request.result;
        done(value);
      };
    });
  }
  saveSource(revision: string, source: string): Promise<void> {
    return this.transaction('readwrite', (store, done) => {
      store.put(source, revision);
      done();
    });
  }
  removeSource(revision: string): Promise<void> {
    return this.transaction('readwrite', (store, done) => {
      store.delete(revision);
      done();
    });
  }
  pruneSources(revisions: string[]): Promise<void> {
    return this.transaction('readwrite', (store, done) => {
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const key of keys.result)
          if (typeof key !== 'string' || !revisions.includes(key))
            store.delete(key);
        done();
      };
    });
  }
}

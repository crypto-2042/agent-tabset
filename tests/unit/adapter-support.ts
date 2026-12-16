import type { AdapterStorage } from '../../apps/extension/runtime/adapters.js';
import {
  parse,
  AdapterManifestV1Schema,
  AdapterPackageSchema,
} from '../../packages/protocol/src/index.js';
export class MemoryAdapterStorage implements AdapterStorage {
  value: unknown;
  sources = new Map<string, unknown>();
  failMetadata = false;
  metadata() {
    return Promise.resolve(structuredClone(this.value));
  }
  saveMetadata(value: unknown) {
    if (this.failMetadata)
      return Promise.reject(new Error('Interrupted metadata write'));
    this.value = structuredClone(value);
    return Promise.resolve();
  }
  source(revision: string) {
    return Promise.resolve(this.sources.get(revision));
  }
  saveSource(revision: string, source: string) {
    this.sources.set(revision, source);
    return Promise.resolve();
  }
  removeSource(revision: string) {
    this.sources.delete(revision);
    return Promise.resolve();
  }
  pruneSources(revisions: string[]) {
    for (const key of this.sources.keys())
      if (!revisions.includes(key)) this.sources.delete(key);
    return Promise.resolve();
  }
}
const legacyPackage = parse(AdapterPackageSchema, {
  manifest: {
    schemaVersion: 1,
    id: 'test-adapter',
    name: 'Test adapter',
    version: '0.2.0',
    matches: ['https://example.com/*'],
    entry: 'index.js',
    tools: [{ name: 'read', risk: 'READ' }],
  },
  source: '// user selected source\r\n',
});

export const adapterPackage = {
  ...legacyPackage,
  manifest: parse(AdapterManifestV1Schema, legacyPackage.manifest),
};

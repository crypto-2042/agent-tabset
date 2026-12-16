import { describe, expect, it } from 'vitest';
import {
  parse,
  TraceEventSchema,
  TraceListSchema,
  MAX_TRACE_EVENTS,
  MAX_TRACE_ARG_ENTRIES,
  summarizeTraceArguments,
  adapterDigests,
} from '../../packages/protocol/src/index.js';
import type { TraceEvent } from '../../packages/protocol/src/index.js';
import { AdapterRepository } from '../../apps/extension/runtime/adapters.js';
import { MemoryAdapterStorage, adapterPackage } from './adapter-support.js';
const base = () => ({
  id: crypto.randomUUID(),
  timestamp: Date.now(),
  type: 'TASK_CREATED',
});
describe('bounded audit contract', () => {
  it('accepts old records and metadata-only extended records', () => {
    expect(parse(TraceEventSchema, base())).toMatchObject({
      type: 'TASK_CREATED',
    });
    expect(
      parse(TraceEventSchema, {
        ...base(),
        type: 'TOOL_CALL_COMPLETED',
        actor: 'agent',
        connectionId: crypto.randomUUID(),
        callId: crypto.randomUUID(),
        toolName: 'search_repositories',
        origin: 'https://github.com',
        pageTitle: 'GitHub Trending',
        argEntries: [{ key: 'query', value: 'webmcp' }],
        risk: 'WRITE',
        durationMs: 12,
      }),
    ).toMatchObject({
      actor: 'agent',
      toolName: 'search_repositories',
      origin: 'https://github.com',
      pageTitle: 'GitHub Trending',
      durationMs: 12,
    });
  });
  it('persists argument types without caller-supplied values and bounds the summary', () => {
    expect(summarizeTraceArguments({})).toEqual([]);
    const summary = summarizeTraceArguments({
      query: '  webmcp\n  adapters  ',
      apiKey: 'secret-value',
      access_token: 'abc',
      authHeader: 'Bearer super-secret-token',
      rawToken: 'ghp_1234567890abcdef1234567890abcdef',
      nested: { secretChild: 'hidden', page: 1 },
      tags: ['a', 'b'],
      extra1: 'one',
      extra2: 'two',
    });
    expect(summary).toHaveLength(MAX_TRACE_ARG_ENTRIES);
    expect(summary).toEqual([
      { key: 'query', value: '[string]' },
      { key: 'apiKey', value: '[redacted]' },
      { key: 'access_token', value: '[redacted]' },
      { key: 'authHeader', value: '[redacted]' },
      { key: 'rawToken', value: '[redacted]' },
      { key: '…', value: '+4 more' },
    ]);
    expect(
      summarizeTraceArguments({
        nested: { secretChild: 'hidden', page: 1 },
        tags: ['a', 'b'],
        keyword: 'agent-tabset',
        cardNumber: '4111111111111111',
        verificationCode: '735',
        otp: 123456,
      }),
    ).toEqual([
      { key: 'nested', value: '[object]' },
      { key: 'tags', value: '[array]' },
      { key: 'keyword', value: '[string]' },
      { key: 'cardNumber', value: '[string]' },
      { key: 'verificationCode', value: '[string]' },
      { key: 'otp', value: '[number]' },
    ]);
  });
  it.each([-1, Infinity, NaN, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid duration %s',
    (durationMs) => {
      expect(() =>
        parse(TraceEventSchema, { ...base(), durationMs }),
      ).toThrow();
    },
  );
  it.each(['arguments', 'preview', 'result', 'source', 'secret', 'url'])(
    'rejects payload field %s',
    (field) => {
      expect(() =>
        parse(TraceEventSchema, { ...base(), [field]: 'sensitive' }),
      ).toThrow();
    },
  );
  it('retains the trace count bound', () => {
    expect(() =>
      parse(
        TraceListSchema,
        Array.from({ length: MAX_TRACE_EVENTS + 1 }, base),
      ),
    ).toThrow();
  });
});
it('records only committed Adapter lifecycle changes without source or manifest data', async () => {
  const storage = new MemoryAdapterStorage();
  const events: TraceEvent[] = [];
  const repository = new AdapterRepository(storage, {
    append: (event) => {
      events.push(event);
      return Promise.resolve();
    },
    list: () => Promise.resolve(events),
  });
  const digest = (await adapterDigests(adapterPackage)).packageDigest;
  storage.failMetadata = true;
  await expect(repository.install(adapterPackage, digest)).rejects.toThrow();
  expect(events).toEqual([]);
  storage.failMetadata = false;
  await repository.install(adapterPackage, digest);
  await repository.enable(adapterPackage.manifest.id, false);
  await repository.enable(adapterPackage.manifest.id, false);
  await repository.enable(adapterPackage.manifest.id, true);
  await repository.remove(adapterPackage.manifest.id);
  expect(events.map((event) => event.type)).toEqual([
    'ADAPTER_INSTALLED',
    'ADAPTER_DISABLED',
    'ADAPTER_ENABLED',
    'ADAPTER_REMOVED',
  ]);
  expect(
    events.every(
      (event) =>
        event.actor === 'user' &&
        event.adapterId === adapterPackage.manifest.id,
    ),
  ).toBe(true);
  expect(JSON.stringify(events)).not.toContain(adapterPackage.source);
  expect(events.every((event) => !('manifest' in event))).toBe(true);
});

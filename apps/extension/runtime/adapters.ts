import type { ActivityLog } from './ports.js';
import {
  AdapterPackageSchema,
  AdapterRecordV2Schema,
  AdapterStoreSchema,
  AdapterSourceSchema,
  MAX_INSTALLED_ADAPTERS,
  MAX_ADAPTER_SUMMARY_LENGTH,
  adapterPermissionPatterns,
  adapterUpdateBlock,
  adapterDigests,
  parse,
  parseAdapterStore,
  RuntimeFailure,
  TraceEventSchema,
} from '@agent-tabset/protocol';
import type {
  AdapterPackage,
  AdapterProvenance,
  AdapterRecord,
  AdapterUpdateExpected,
} from '@agent-tabset/protocol';

export interface AdapterStorage {
  metadata(): Promise<unknown>;
  saveMetadata(value: unknown): Promise<void>;
  source(revision: string): Promise<unknown>;
  saveSource(revision: string, source: string): Promise<void>;
  removeSource(revision: string): Promise<void>;
  pruneSources(revisions: string[]): Promise<void>;
}
export class AdapterRepository {
  constructor(
    private readonly storage: AdapterStorage,
    private readonly activity?: ActivityLog,
  ) {}
  private record(
    type:
      | 'ADAPTER_INSTALLED'
      | 'ADAPTER_UPDATED'
      | 'ADAPTER_ENABLED'
      | 'ADAPTER_DISABLED'
      | 'ADAPTER_REMOVED',
    record: AdapterRecord,
  ): Promise<void> {
    return (
      this.activity?.append(
        parse(TraceEventSchema, {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          type,
          actor: 'user',
          adapterId: record.manifest.id,
        }),
      ) ?? Promise.resolve()
    );
  }
  async records(): Promise<AdapterRecord[]> {
    const value = await this.storage.metadata();
    return parseAdapterStore(
      value === undefined ? { version: 2, adapters: [] } : value,
    ).adapters;
  }
  async verified(record: AdapterRecord): Promise<AdapterPackage> {
    try {
      const source = parse(
        AdapterSourceSchema,
        await this.storage.source(record.revision),
      );
      const pack = { manifest: record.manifest, source };
      const hashes = await adapterDigests(pack);
      if (
        hashes.sourceDigest !== record.sourceDigest ||
        hashes.packageDigest !== record.packageDigest
      )
        throw new Error('Digest mismatch');
      return pack;
    } catch {
      throw new RuntimeFailure('ADAPTER_INTEGRITY_FAILED');
    }
  }
  async summaries() {
    const groups = new Map<string, Set<string>>();
    for (const { enabled, integrity, manifest } of await this.views()) {
      if (!enabled || integrity !== 'verified') continue;
      const description = manifest.description?.trim() ?? '';
      const summary = (description.length ? description : manifest.name)
        .slice(0, MAX_ADAPTER_SUMMARY_LENGTH)
        .replace(/[\uD800-\uDBFF]$/, '');
      for (const pattern of adapterPermissionPatterns(manifest)) {
        if (
          manifest.schemaVersion === 1 &&
          manifest.excludeMatches.includes(pattern)
        )
          continue;
        const domain = new URL(pattern).hostname;
        const descriptions = groups.get(domain) ?? new Set<string>();
        descriptions.add(summary);
        groups.set(domain, descriptions);
      }
    }
    return Array.from(groups, ([domain, descriptions]) => ({
      domain,
      description: [...descriptions],
    }));
  }
  async views() {
    return Promise.all(
      (await this.records()).map(async (record) => {
        try {
          const pack = await this.verified(record);
          if (record.manifest.schemaVersion === 3)
            return { ...record, integrity: 'verified' as const };
          const toolDescriptions = extractAdapterToolDescriptions(
            pack.source,
            record.manifest.tools.map((tool) => tool.name),
          );
          return {
            ...record,
            integrity: 'verified' as const,
            ...(Object.keys(toolDescriptions).length > 0
              ? { toolDescriptions }
              : {}),
          };
        } catch {
          return { ...record, integrity: 'failed' as const };
        }
      }),
    );
  }
  // Migrates a legacy v1 store once, validating it completely before anything is
  // written. Legacy records keep their revision and digests and gain `unknown`
  // provenance: the fact that a copy predates source tracking is recorded as
  // "unrecorded", never inferred backwards into a marketplace claim. A store that
  // cannot be validated or saved fails closed instead of being replaced with an empty one.
  async restore(): Promise<void> {
    const value = await this.storage.metadata();
    if (value !== undefined) {
      const migrated = parseAdapterStore(value);
      // Only rewriting when the stored document actually differs keeps startup from
      // touching a store that is already current.
      if (JSON.stringify(value) !== JSON.stringify(migrated))
        await this.storage.saveMetadata(migrated);
    }
    // Metadata is the commit point. Interrupted writes leave inert orphan source.
    await this.storage.pruneSources(
      (await this.records()).map((record) => record.revision),
    );
  }
  async install(input: AdapterPackage, reviewedDigest: string): Promise<void> {
    return this.commit(input, reviewedDigest, {
      provenance: { kind: 'local-import' },
      expected: undefined,
    });
  }
  async update(
    input: AdapterPackage,
    reviewedDigest: string,
    expected: AdapterUpdateExpected,
  ): Promise<void> {
    return this.commit(input, reviewedDigest, {
      provenance: { kind: 'local-import' },
      expected,
    });
  }
  // The single commit path for first installations and updates, driven either by a local
  // file import or by a trusted marketplace review. Source is written and verified before
  // the metadata pointer moves, so an interrupted commit leaves the previous usable
  // installation in place. `expected` is absent only for a reviewed first installation.
  async commit(
    input: AdapterPackage,
    reviewedDigest: string,
    options: {
      provenance: AdapterProvenance;
      expected: AdapterUpdateExpected | undefined;
    },
  ): Promise<void> {
    const pack = parse(AdapterPackageSchema, input);
    const hashes = await adapterDigests(pack);
    if (hashes.packageDigest !== reviewedDigest)
      throw new RuntimeFailure('ADAPTER_INTEGRITY_FAILED');
    const records = await this.records();
    const index = records.findIndex(
      (record) => record.manifest.id === pack.manifest.id,
    );
    const previous = records[index];
    if (previous) {
      const blocked = adapterUpdateBlock(previous.manifest, pack.manifest);
      if (blocked)
        throw new RuntimeFailure(
          blocked === 'version' ? 'REVIEW_CHANGED' : 'ADAPTER_INTEGRITY_FAILED',
        );
      if (!options.expected)
        throw new RuntimeFailure('ADAPTER_ALREADY_INSTALLED');
      if (
        previous.revision !== options.expected.revision ||
        previous.packageDigest !== options.expected.packageDigest ||
        previous.enabled !== options.expected.enabled
      )
        throw new RuntimeFailure('REVIEW_CHANGED');
    } else if (options.expected)
      throw new RuntimeFailure('ADAPTER_NOT_AVAILABLE');
    if (!previous && records.length >= MAX_INSTALLED_ADAPTERS)
      throw new RuntimeFailure('INVALID_ARGUMENT');
    const record = parse(AdapterRecordV2Schema, {
      ...(previous ?? {
        revision: crypto.randomUUID(),
        enabled: true,
        installedAt: Date.now(),
      }),
      manifest: pack.manifest,
      ...hashes,
      provenance: options.provenance,
      // An update keeps its installation identity and enabled state but always moves to
      // a new revision; provenance is bound to that revision, never a side table.
      ...(previous ? { revision: crypto.randomUUID() } : {}),
    });
    // Both sources survive an uncertain commit; only the metadata pointer authorizes use.
    await this.storage.saveSource(record.revision, pack.source);
    await this.verified(record);
    if (previous) records[index] = record;
    else records.push(record);
    try {
      await this.storage.saveMetadata(
        parse(AdapterStoreSchema, { version: 2, adapters: records }),
      );
    } catch (error) {
      // An uncertain acknowledgement is resolved by reading back this exact revision. A
      // read that itself fails must not trigger a retry or a blind rollback.
      const committed = (await this.records()).find(
        (item) => item.manifest.id === record.manifest.id,
      );
      if (
        committed?.revision !== record.revision ||
        committed.packageDigest !== record.packageDigest ||
        committed.enabled !== record.enabled
      )
        throw error;
    }
    if (previous) {
      // Cleanup cannot undo a confirmed installation. Startup prunes any leftovers.
      await this.storage.removeSource(previous.revision).catch(() => {});
      await this.record('ADAPTER_UPDATED', record);
    } else await this.record('ADAPTER_INSTALLED', record);
  }
  async enable(id: string, enabled: boolean): Promise<void> {
    const records = await this.records();
    const record = records.find((record) => record.manifest.id === id);
    if (!record) throw new RuntimeFailure('ADAPTER_NOT_AVAILABLE');
    if (enabled) await this.verified(record);
    if (record.enabled === enabled) return;
    record.enabled = enabled;
    await this.storage.saveMetadata(
      parse(AdapterStoreSchema, { version: 2, adapters: records }),
    );
    await this.record(enabled ? 'ADAPTER_ENABLED' : 'ADAPTER_DISABLED', record);
  }
  async remove(id: string): Promise<void> {
    const records = await this.records();
    const record = records.find((record) => record.manifest.id === id);
    if (!record) throw new RuntimeFailure('ADAPTER_NOT_AVAILABLE');
    await this.storage.saveMetadata(
      parse(AdapterStoreSchema, {
        version: 2,
        adapters: records.filter((item) => item !== record),
      }),
    );
    await this.storage.removeSource(record.revision).catch(() => {});
    await this.record('ADAPTER_REMOVED', record);
  }
}

type SourceToken =
  | { kind: 'id'; value: string }
  | { kind: 'str'; value: string; static: boolean }
  | { kind: 'punct'; value: string }
  | { kind: 'other' };

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'else',
  'do',
]);

function readStringLiteral(
  source: string,
  start: number,
): { token: SourceToken; next: number } {
  const quote = source[start] ?? "'";
  let index = start + 1;
  let value = '';
  let isStatic = true;
  while (index < source.length) {
    const ch = source[index];
    if (ch === quote) {
      return {
        token: { kind: 'str', value, static: isStatic },
        next: index + 1,
      };
    }
    if (quote === '`' && ch === '$' && source[index + 1] === '{') {
      isStatic = false;
    }
    if (ch === '\\' && index + 1 < source.length) {
      const esc = source[index + 1];
      if (esc === 'n') value += '\n';
      else if (esc === 'r') value += '\r';
      else if (esc === 't') value += '\t';
      else if (
        esc === 'u' &&
        /^[0-9a-fA-F]{4}$/.test(source.slice(index + 2, index + 6))
      ) {
        value += String.fromCharCode(
          Number.parseInt(source.slice(index + 2, index + 6), 16),
        );
        index += 6;
        continue;
      } else if (esc !== undefined) {
        value += esc;
      }
      index += 2;
      continue;
    }
    if ((quote === "'" || quote === '"') && (ch === '\n' || ch === '\r')) {
      return { token: { kind: 'other' }, next: index + 1 };
    }
    value += ch ?? '';
    index += 1;
  }
  return { token: { kind: 'other' }, next: index };
}

function canStartRegex(prev: SourceToken | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === 'id') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind === 'punct') return prev.value !== ')' && prev.value !== ']';
  return false;
}

function tokenizeAdapterSource(source: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  let index = 0;
  while (index < source.length) {
    const ch = source[index] ?? '';
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    // Line comment
    if (ch === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    // Block comment
    if (ch === '/' && source[index + 1] === '*') {
      index += 2;
      while (
        index + 1 < source.length &&
        !(source[index] === '*' && source[index + 1] === '/')
      ) {
        index += 1;
      }
      index += 2;
      continue;
    }
    // Regex literal
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      index += 1;
      let inClass = false;
      while (index < source.length) {
        const current = source[index];
        if (current === '\\') {
          index += 2;
          continue;
        }
        if (current === '[') inClass = true;
        else if (current === ']') inClass = false;
        else if (current === '/' && !inClass) {
          index += 1;
          while (index < source.length && /[a-z]/i.test(source[index] ?? ''))
            index += 1;
          break;
        } else if (current === '\n' || current === '\r') {
          break;
        }
        index += 1;
      }
      tokens.push({ kind: 'other' });
      continue;
    }
    // String or template literal
    if (ch === "'" || ch === '"' || ch === '`') {
      const read = readStringLiteral(source, index);
      tokens.push(read.token);
      index = read.next;
      continue;
    }
    // Identifier
    if (/[a-zA-Z_$]/.test(ch)) {
      let end = index + 1;
      while (end < source.length && /[a-zA-Z0-9_$]/.test(source[end] ?? ''))
        end += 1;
      tokens.push({ kind: 'id', value: source.slice(index, end) });
      index = end;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch)) {
      let end = index + 1;
      while (end < source.length && /[0-9a-zA-Z._]/.test(source[end] ?? ''))
        end += 1;
      tokens.push({ kind: 'other' });
      index = end;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    index += 1;
  }
  return tokens;
}

function readConcatenatedStaticString(
  tokens: readonly SourceToken[],
  start: number,
): { value: string; next: number } | undefined {
  const first = tokens[start];
  if (first?.kind !== 'str' || !first.static) return undefined;
  let value = first.value;
  let index = start + 1;
  while (index + 1 < tokens.length) {
    const plus = tokens[index];
    const nextStr = tokens[index + 1];
    if (
      plus?.kind === 'punct' &&
      plus.value === '+' &&
      nextStr?.kind === 'str' &&
      nextStr.static
    ) {
      value += nextStr.value;
      index += 2;
      continue;
    }
    break;
  }
  const terminator = tokens[index];
  if (
    terminator &&
    !(
      terminator.kind === 'punct' &&
      (terminator.value === ',' || terminator.value === '}')
    )
  ) {
    return undefined;
  }
  return { value, next: index };
}

// Statically extracts top-level `description` string literals from verified
// `registerTool({ ... })` calls for declared tool names. Never evaluates adapter code
// and ignores nested `inputSchema.properties.*.description` fields by tracking brace depth.
export function extractAdapterToolDescriptions(
  source: string,
  declaredNames: readonly string[],
): Record<string, string> {
  if (!declaredNames.length || !source.includes('registerTool')) return {};
  const allowed = new Set(declaredNames);
  const tokens = tokenizeAdapterSource(source);
  const descriptions: Record<string, string> = {};

  for (let i = 0; i + 2 < tokens.length; i += 1) {
    const call = tokens[i];
    const openParen = tokens[i + 1];
    const openBrace = tokens[i + 2];
    if (
      call?.kind !== 'id' ||
      call.value !== 'registerTool' ||
      openParen?.kind !== 'punct' ||
      openParen.value !== '(' ||
      openBrace?.kind !== 'punct' ||
      openBrace.value !== '{'
    ) {
      continue;
    }
    let depth = 1;
    let parenDepth = 0;
    let bracketDepth = 0;
    let index = i + 3;
    let toolName: string | undefined;
    let toolDescription: string | undefined;
    let atPropertyStart = true;

    while (index < tokens.length && depth > 0) {
      const token = tokens[index];
      if (!token) break;
      if (token.kind === 'punct' && token.value === '{') {
        depth += 1;
        atPropertyStart = false;
        index += 1;
        continue;
      }
      if (token.kind === 'punct' && token.value === '}') {
        depth -= 1;
        if (depth === 1) atPropertyStart = false;
        index += 1;
        continue;
      }
      if (token.kind === 'punct' && token.value === '(') {
        parenDepth += 1;
        atPropertyStart = false;
        index += 1;
        continue;
      }
      if (token.kind === 'punct' && token.value === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        atPropertyStart = false;
        index += 1;
        continue;
      }
      if (token.kind === 'punct' && token.value === '[') {
        bracketDepth += 1;
        atPropertyStart = false;
        index += 1;
        continue;
      }
      if (token.kind === 'punct' && token.value === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
        atPropertyStart = false;
        index += 1;
        continue;
      }
      if (depth === 1 && parenDepth === 0 && bracketDepth === 0) {
        if (token.kind === 'punct' && token.value === ',') {
          atPropertyStart = true;
          index += 1;
          continue;
        }
        if (
          atPropertyStart &&
          (token.kind === 'id' || (token.kind === 'str' && token.static)) &&
          (token.value === 'name' || token.value === 'description')
        ) {
          const colon = tokens[index + 1];
          if (colon?.kind === 'punct' && colon.value === ':') {
            const parsed = readConcatenatedStaticString(tokens, index + 2);
            if (parsed) {
              if (token.value === 'name') toolName = parsed.value.trim();
              else toolDescription = parsed.value.trim();
              atPropertyStart = false;
              index = parsed.next;
              continue;
            }
          }
        }
        atPropertyStart = false;
      }
      index += 1;
    }

    if (
      toolName &&
      toolDescription &&
      allowed.has(toolName) &&
      toolDescription.length <= 4096
    ) {
      descriptions[toolName] = toolDescription;
    }
    i = Math.max(i, index - 1);
  }

  return descriptions;
}

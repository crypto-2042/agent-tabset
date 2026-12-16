import { isAdapterId } from '@agent-tabset/domain';
import type { AdapterId } from '@agent-tabset/domain';
import * as v from 'valibot';
import { OriginSchema, JsonObjectSchema, canonicalJson } from './primitives.js';

export const MAX_ADAPTER_SOURCE_BYTES = 256 * 1024;
export const MAX_ADAPTER_TOOLS = 100;
export const MAX_ADAPTER_MATCHES = 32;
export const AdapterIdSchema = v.custom<AdapterId>(isAdapterId);

const TextSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(200),
  v.check((value) => value.trim().length > 0),
);

// Deliberately narrower than Chrome's complete match-pattern language.
export const AdapterMatchPatternSchema = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.check((value) => {
    if (!/^https?:\/\/[a-z0-9.-]+\/\*$/.test(value)) return false;
    try {
      const url = new URL(value);
      return (
        `${url.origin}/*` === value &&
        url.hostname.length <= 253 &&
        url.hostname
          .split('.')
          .every((label) =>
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
          )
      );
    } catch {
      return false;
    }
  }),
);
const MatchListSchema = v.pipe(
  v.array(AdapterMatchPatternSchema),
  v.maxLength(MAX_ADAPTER_MATCHES),
  v.check((values) => new Set(values).size === values.length),
);

export const AdapterRiskSchema = v.picklist(['READ', 'WRITE', 'CONSEQUENTIAL']);
export const AdapterToolDeclarationSchema = v.strictObject({
  name: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(200),
    v.check((value) => value.trim() === value),
    v.regex(/^[a-zA-Z][a-zA-Z0-9_.-]*$/),
  ),
  risk: v.optional(AdapterRiskSchema, 'WRITE'),
  description: v.exactOptional(v.pipe(v.string(), v.maxLength(4096))),
});
export function parseAdapterPath(pattern: string): string | undefined {
  if (pattern.length < 1 || pattern.length > 200) return undefined;
  try {
    new RegExp(pattern);
  } catch {
    return undefined;
  }
  return pattern;
}

// This function also runs inside the pinned USER_SCRIPT document. Keep it self-contained.
export function adapterPathMatches(
  pattern: string,
  pathname: string,
  hash = '',
): boolean {
  const clean = (value: string) => !/%2f|%5c/i.test(value);
  if (pathname.length + hash.length > 2048 || !clean(pathname)) return false;
  // Legacy paths only allow disjoint, bounded route patterns. Fail closed on
  // repetition of groups, wildcard repeats, alternatives and backreferences.
  const fixed = pattern
    .replaceAll('[^/]+', 'X')
    .replaceAll('\\.', 'x')
    .replace(/\(\?<\w+>/g, '(');
  if (/[+*?{}|\\]/.test(fixed) || pattern.length > 200) return false;
  const plain = pattern.replace(/\(\?<\w+>/g, '(').replace(/[()]/g, '');
  if (
    plain
      .split('[^/]+')
      .some(
        (part, i, parts) =>
          (i > 0 &&
            !part.startsWith('/') &&
            part !== '$' &&
            !(i === parts.length - 1 && !part)) ||
          (i < parts.length - 1 && !part.endsWith('/')),
      )
  )
    return false;
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    return false;
  }
  // Unanchored patterns match a substring, so test the pathname on its own first
  // and then the pathname with its hash route to cover hash-based routers.
  if (regex.test(pathname)) return true;
  const [hashRoute = ''] = hash.split('?', 1);
  return (
    hashRoute !== '' && clean(hashRoute) && regex.test(pathname + hashRoute)
  );
}

export const AdapterPathSchema = v.pipe(
  v.string(),
  v.check((pattern) => parseAdapterPath(pattern) !== undefined),
);
export const AdapterOriginSchema = v.pipe(
  OriginSchema,
  v.check((origin) => !origin.includes('*')),
);
const AdapterToolDeclarationV2Schema = v.strictObject({
  ...AdapterToolDeclarationSchema.entries,
  pathMatches: v.exactOptional(AdapterPathSchema),
});
export const AdapterVersionSchema = v.pipe(
  v.string(),
  v.maxLength(64),
  v.check((value) => value.trim() === value),
  v.regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/),
);
const manifestEntries = {
  id: AdapterIdSchema,
  name: TextSchema,
  version: AdapterVersionSchema,
  description: v.exactOptional(v.pipe(v.string(), v.maxLength(4096))),
  author: v.exactOptional(TextSchema),
};
const uniqueTools = (tools: readonly { name: string }[]) =>
  new Set(tools.map((tool) => tool.name)).size === tools.length;

// Preserve v1 field order because the normalized manifest is hashed as JSON.
export const AdapterManifestV1Schema = v.strictObject({
  schemaVersion: v.literal(1),
  ...manifestEntries,
  matches: v.pipe(MatchListSchema, v.minLength(1)),
  excludeMatches: v.optional(MatchListSchema, () => []),
  entry: v.literal('index.js'),
  tools: v.pipe(
    v.array(AdapterToolDeclarationSchema),
    v.minLength(1),
    v.maxLength(MAX_ADAPTER_TOOLS),
    v.check((tools) => uniqueTools(tools)),
  ),
});
export const AdapterManifestV2Schema = v.strictObject({
  schemaVersion: v.literal(2),
  ...manifestEntries,
  origin: AdapterOriginSchema,
  entry: v.literal('index.js'),
  tools: v.pipe(
    v.array(AdapterToolDeclarationV2Schema),
    v.minLength(1),
    v.maxLength(MAX_ADAPTER_TOOLS),
    v.check((tools) => uniqueTools(tools)),
  ),
});
// V3 patterns are exact routes with whole-segment parameters. No user regex.
export function matchAdapterRoute(
  pattern: string,
  pathname: string,
  hash = '',
): boolean {
  const route = pattern.includes('#')
    ? pathname + hash.split('?', 1)[0]
    : pathname;
  if (route.length > 2048 || /%2f|%5c/i.test(route)) return false;
  const expected = pattern.split('/');
  const actual = route.split('/');
  return (
    actual.length === expected.length &&
    expected.every((segment, index) =>
      segment.startsWith(':')
        ? !!actual[index] && !actual[index]?.includes('#')
        : segment === actual[index],
    )
  );
}

export const AdapterV3ToolSchema = v.pipe(
  v.strictObject({
    name: AdapterToolDeclarationSchema.entries.name,
    title: v.exactOptional(TextSchema),
    description: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
    inputSchema: JsonObjectSchema,
    outputSchema: v.exactOptional(JsonObjectSchema),
    annotations: v.exactOptional(
      v.strictObject({
        readOnlyHint: v.exactOptional(v.boolean()),
        consequentialHint: v.exactOptional(v.boolean()),
        untrustedContentHint: v.exactOptional(v.boolean()),
        debugging: v.exactOptional(v.boolean()),
      }),
    ),
    risk: v.exactOptional(AdapterRiskSchema),
    pathMatches: v.exactOptional(
      v.pipe(
        v.string(),
        v.maxLength(200),
        v.check(
          (path) =>
            path.startsWith('/') &&
            path.split('#').length <= 2 &&
            path
              .split('/')
              .every(
                (part) =>
                  /^(?::[A-Za-z][A-Za-z0-9_]*|[A-Za-z0-9_.~-]*#?)$/.test(
                    part,
                  ) &&
                  part !== '.' &&
                  part !== '..',
              ),
        ),
      ),
    ),
  }),
  v.transform((tool) => ({ ...tool, risk: effectiveRisk(tool) })),
);
function effectiveRisk(tool: {
  risk?: AdapterRisk;
  annotations?: { readOnlyHint?: boolean; consequentialHint?: boolean };
}): AdapterRisk {
  if (tool.risk === 'CONSEQUENTIAL' || tool.annotations?.consequentialHint)
    return 'CONSEQUENTIAL';
  return tool.risk !== 'WRITE' && tool.annotations?.readOnlyHint
    ? 'READ'
    : 'WRITE';
}
export const AdapterManifestV3Schema = v.strictObject({
  schemaVersion: v.literal(3),
  ...manifestEntries,
  origin: AdapterOriginSchema,
  entry: v.literal('index.js'),
  capabilities: v.strictObject({
    domRead: v.boolean(),
    domWrite: v.boolean(),
    network: v.pipe(v.array(OriginSchema), v.maxLength(32)),
    openTabs: v.boolean(),
    storage: v.boolean(),
  }),
  publisher: v.exactOptional(
    v.strictObject({
      publicKey: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
      signature: v.pipe(v.string(), v.regex(/^[a-f0-9]{128}$/)),
    }),
  ),
  tools: v.pipe(
    v.array(AdapterV3ToolSchema),
    v.minLength(1),
    v.maxLength(MAX_ADAPTER_TOOLS),
    v.check((tools) => uniqueTools(tools)),
  ),
});
export type AdapterV3Tool = v.InferOutput<typeof AdapterV3ToolSchema>;
export type AdapterV3Definition = v.InferInput<typeof AdapterV3ToolSchema>;
export const AdapterManifestSchema = v.variant('schemaVersion', [
  AdapterManifestV1Schema,
  AdapterManifestV2Schema,
  AdapterManifestV3Schema,
]);
export const AdapterSourceSchema = v.pipe(
  v.string(),
  // JSON imports can encode lone surrogates which TextEncoder would replace.
  // Reject them so reviewed source hashes bind the exact executable text.
  v.check((source) => !/[\uD800-\uDFFF]/u.test(source)),
  v.minLength(1),
  v.maxLength(MAX_ADAPTER_SOURCE_BYTES),
  v.check((source) => source.trim().length > 0),
  v.check(
    (source) =>
      new TextEncoder().encode(source).byteLength <= MAX_ADAPTER_SOURCE_BYTES,
  ),
);
export const AdapterPackageSchema = v.strictObject({
  manifest: AdapterManifestSchema,
  source: AdapterSourceSchema,
});

export type AdapterManifest = v.InferOutput<typeof AdapterManifestSchema>;
export type AdapterToolDeclaration =
  v.InferOutput<typeof AdapterToolDeclarationV2Schema> | AdapterV3Tool;
export type AdapterRisk = v.InferOutput<typeof AdapterRiskSchema>;
export type AdapterPackage = v.InferOutput<typeof AdapterPackageSchema>;

export const DigestSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{64}$/),
  v.length(64),
);
export function adapterSigningPayload(pack: AdapterPackage) {
  const { manifest, source } = v.parse(AdapterPackageSchema, pack);
  if (manifest.schemaVersion !== 3) throw new Error('Signing requires V3');
  const { publisher, ...unsigned } = manifest;
  void publisher;
  return new TextEncoder().encode(
    canonicalJson(['AgentTabset/v3', unsigned, source]),
  );
}
export async function adapterDigests(
  input: AdapterPackage,
): Promise<{ sourceDigest: string; packageDigest: string }> {
  const value = v.parse(AdapterPackageSchema, input);
  const hash = async (text: string) => {
    const buffer = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(text),
    );
    return Array.from(new Uint8Array(buffer), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  };
  if (value.manifest.schemaVersion === 3 && value.manifest.publisher) {
    const { publisher } = value.manifest;
    const bytes = (hex: string) =>
      Uint8Array.from(hex.match(/../g) ?? [], (s) => Number.parseInt(s, 16));
    const key = await crypto.subtle.importKey(
      'raw',
      bytes(publisher.publicKey),
      'Ed25519',
      false,
      ['verify'],
    );
    const message = adapterSigningPayload(value);
    if (
      !(await crypto.subtle.verify(
        'Ed25519',
        key,
        bytes(publisher.signature),
        message,
      ))
    )
      throw new Error('Invalid publisher signature');
  }
  const sourceDigest = await hash(value.source);
  return {
    sourceDigest,
    packageDigest: await hash(
      value.manifest.schemaVersion === 3
        ? canonicalJson([value.manifest, sourceDigest])
        : JSON.stringify([value.manifest, sourceDigest]),
    ),
  };
}
export function adapterPermissionPatterns(manifest: AdapterManifest): string[] {
  // Chrome host patterns omit ports. V2 enforces the exact port independently.
  if (manifest.schemaVersion === 1) return manifest.matches;
  const origin = new URL(manifest.origin);
  return [`${origin.protocol}//${origin.hostname}/*`];
}

export function applicableAdapterTools(
  manifest: AdapterManifest,
  url: URL,
): AdapterToolDeclaration[] {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return [];
  if (manifest.schemaVersion === 1) {
    const pattern = `${url.protocol}//${url.hostname}/*`;
    return manifest.matches.includes(pattern) &&
      !manifest.excludeMatches.includes(pattern)
      ? manifest.tools
      : [];
  }
  if (url.origin !== manifest.origin) return [];
  const pathname = url.pathname;
  return manifest.tools.filter(({ pathMatches }) => {
    if (pathMatches === undefined) return true;
    if (manifest.schemaVersion === 3)
      return matchAdapterRoute(pathMatches, pathname, url.hash);
    const pattern = parseAdapterPath(pathMatches);
    return (
      pattern !== undefined && adapterPathMatches(pattern, pathname, url.hash)
    );
  });
}

export function adapterMatches(
  manifest: AdapterManifest,
  url: string,
): boolean {
  return applicableAdapterTools(manifest, new URL(url)).length > 0;
}

// Leave space for the trusted panel request wrapper and normalized manifest defaults.
export const MAX_ADAPTER_PACKAGE_BYTES = 512 * 1024 - 8192;
export const AdapterBundleTextSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(MAX_ADAPTER_PACKAGE_BYTES),
  v.check(
    (text) =>
      new TextEncoder().encode(text).byteLength <= MAX_ADAPTER_PACKAGE_BYTES,
  ),
);
export function parseAdapterBundle(text: string): AdapterPackage {
  const raw: unknown = JSON.parse(v.parse(AdapterBundleTextSchema, text));
  return v.parse(AdapterPackageSchema, raw);
}

// Compares two validated three-part adapter versions (major.minor.patch) using
// arbitrary-precision integers so multi-digit segments never sort lexicographically.
export function compareAdapterVersions(
  left: string,
  right: string,
): -1 | 0 | 1 {
  const a = v
    .parse(AdapterVersionSchema, left)
    .split('.')
    .map((part) => BigInt(part));
  const b = v
    .parse(AdapterVersionSchema, right)
    .split('.')
    .map((part) => BigInt(part));
  for (let i = 0; i < 3; i++) {
    const av = a[i] ?? 0n;
    const bv = b[i] ?? 0n;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  return 0;
}
export function serializeAdapterBundle(input: AdapterPackage): string {
  return v.parse(
    AdapterBundleTextSchema,
    JSON.stringify(v.parse(AdapterPackageSchema, input)),
  );
}
export function adapterUpdateBlock(
  previous: AdapterManifest | undefined,
  next: AdapterManifest,
) {
  if (previous?.schemaVersion !== 3) return undefined;
  if (next.schemaVersion !== 3) return 'manifest';
  if (
    previous.publisher &&
    previous.publisher.publicKey !== next.publisher?.publicKey
  )
    return 'publisher';
  if (compareAdapterVersions(next.version, previous.version) <= 0)
    return 'version';
  return undefined;
}
export function adapterChanges(
  before: AdapterManifest,
  after: AdapterManifest,
) {
  const added = (old: string[], next: string[]) =>
    next.filter((value) => !old.includes(value));
  const exclusions = (manifest: AdapterManifest) =>
    manifest.schemaVersion === 1 ? manifest.excludeMatches : [];
  const effective = (manifest: AdapterManifest) =>
    manifest.schemaVersion === 1
      ? manifest.matches.filter(
          (value) => !manifest.excludeMatches.includes(value),
        )
      : [manifest.origin];
  const outside = (next: AdapterManifest, old: AdapterManifest) => {
    const previous = effective(old);
    return effective(next).filter(
      (scope) =>
        !previous.includes(scope) &&
        !(
          next.schemaVersion !== 1 &&
          adapterPermissionPatterns(next).some((pattern) =>
            previous.includes(pattern),
          )
        ),
    );
  };
  const path = (manifest: AdapterManifest, name: string) => {
    const tool: AdapterToolDeclaration | undefined = manifest.tools.find(
      (item) => item.name === name,
    );
    return tool ? (tool.pathMatches ?? 'All pages') : 'Not declared';
  };
  const names = [
    ...new Set([...before.tools, ...after.tools].map((tool) => tool.name)),
  ];
  return {
    addedSites: added(
      adapterPermissionPatterns(before),
      adapterPermissionPatterns(after),
    ),
    removedSites: added(
      adapterPermissionPatterns(after),
      adapterPermissionPatterns(before),
    ),
    addedExclusions: added(exclusions(before), exclusions(after)),
    removedExclusions: added(exclusions(after), exclusions(before)),
    expandedAccess: outside(after, before),
    reducedAccess: outside(before, after),
    paths: names.flatMap((name) => {
      if (before.schemaVersion === 1 && after.schemaVersion === 1) return [];
      const old = path(before, name);
      const next = path(after, name);
      return old === next ? [] : [{ name, before: old, after: next }];
    }),
    tools: names.flatMap((name) => {
      const old = before.tools.find((tool) => tool.name === name)?.risk;
      const next = after.tools.find((tool) => tool.name === name)?.risk;
      return old === next
        ? []
        : [{ name, before: old ?? 'absent', after: next ?? 'removed' }];
    }),
  };
}

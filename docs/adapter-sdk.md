# Adapter V3 authoring contract

## Quick start

Use the [minimal template](../packages/adapter-sdk/template) or the [GitHub example](../fixtures/github). From the repository root, choose a new output path.

```sh
pnpm adapter:pack fixtures/github/adapter.json fixtures/github/index.js /tmp/github-repository.json
pnpm adapter:check /tmp/github-repository.json https://github.com/microsoft/vscode
```

In Chrome extension details enable Allow User Scripts. Enable Debug mode in AgentTabset Settings and import the JSON under Adapters. Review the source, permissions and declared capabilities. Grant popup access only if needed for a new tab. Ask the agent to discover tools on the matching page. Discovery verifies the installed source against the reviewed digest without evaluating it.

The checker reports digests, permission patterns and matching tools. Supply a previous package with the same ID as a third argument to compare scope and tool risk. It never fetches the target page. Exit codes are 0 for a match, 2 for no match and 1 for invalid input.

## Author a tool once

A V3 package contains exactly `{manifest, source}`. Start with this authoring file, omitting `tools` to let the packer extract static declarations.

```json
{
  "schemaVersion": 3,
  "id": "heading-reader",
  "name": "Heading reader",
  "version": "1.0.0",
  "origin": "http://127.0.0.1:8787",
  "entry": "index.js",
  "capabilities": {
    "domRead": true,
    "domWrite": false,
    "network": [],
    "openTabs": false,
    "storage": false
  }
}
```

Write a top-level call in `index.js`.

```js
defineTool({
  name: 'read_heading',
  title: 'Read heading',
  description: 'Read the first heading of the current page.',
  pathMatches: '/plain',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', required: ['heading'] },
  annotations: { readOnlyHint: true },
  execute(args, { signal }) {
    signal.throwIfAborted();
    if (Object.keys(args).length) throw new Error('Unexpected arguments');
    return { heading: document.querySelector('h1')?.textContent ?? null };
  },
});
```

Metadata must consist of literals, plain object properties and arrays. Expressions, computed names, spreads and dynamic tool factories cannot be extracted. The packer reads the syntax tree and never imports or executes the source. The SDK exports the TypeScript types `DefineTool`, `AdapterTool`, `AdapterContext` and the runtime schemas. The extension supplies the registration functions inside the isolated user script. The file must be self-contained and cannot import remote dependencies.

Alternatively supply the full `tools` array in the manifest, as in the distributed template. Register the corresponding handlers by name in the source.

```js
toolManager.registerTool({
  name: 'read_heading',
  execute() {
    return { heading: document.querySelector('h1')?.textContent ?? null };
  },
});
```

These two authoring styles use the same local Tool Registry. The isolated binding never publishes into the page's native WebMCP registry. V3 supplies no legacy `agentTabset` argument. Older storage formats remain readable for inspection and replacement. Repackage old scripts and replace regex scopes with templates before relying on V3 behavior.

## Scope and validation

- Specify a canonical HTTP(S) origin with scheme and exact port. Chrome grants cover all ports on the host. The worker and invocation wrapper independently check the narrower execution scope.
- Omit `pathMatches` for the whole origin. Otherwise use an exact path such as `/plain`, a whole-segment parameter such as `/:owner/:repo`, or a hash route such as `/app/#/issues/:id`. Matching ignores query strings, rejects encoded separators and preserves trailing slashes. V3 never evaluates a supplied regular expression. Legacy V2 matching is restricted and may reject older expressions.
- Declare 1–100 uniquely named tools. Each requires a description and JSON object input schema. Optional fields include title, outputSchema and annotations. The worker checks a structural subset of JSON Schema. Providers must validate business rules and unsupported keywords themselves.
- `consequentialHint` and an explicit CONSEQUENTIAL risk take precedence. READ requires an explicit read-only hint and no higher risk. Content returned by third-party scripts remains untrusted. `debugging` identifies developer-oriented tools.
- Capabilities describe expected DOM access, network origins, tab opening and storage. They inform the review and cannot confine arbitrary user script behavior. Treat grant decisions as permission to run the reviewed code with access to the page, including writes. Avoid side effects at registration.

## Signing and updates

Set `AGENT_TABSET_SIGNING_KEY` to the path of a private Ed25519 PEM key outside the repository to sign a new V3 bundle. Keep the private key out of the package. Both the checker and extension verify a supplied signature. Unsigned packages are marked in review.

The signature covers canonical JSON of the array containing the string `AgentTabset/v3`, the normalized manifest without `publisher`, and the exact source. The public key is 32 bytes and the signature is 64 bytes, both in lowercase hex. V3 package hashes use canonical JSON of the complete normalized manifest and source digest in a two-element array. Object keys sort recursively, array order is significant. This preserves verification across Chrome storage key reordering.

On first installation verify the public key independently. A valid signature establishes control of a key. The declared author remains a claim. Updates to V3 require a greater three-part version. A signed installation requires the same key. Review changed permissions, routes, schemas, source and provenance. Removal leaves shared site and popup grants in place. Review them separately in Settings → Site access.

## Execution

Only a tool call evaluates the reviewed source, in a revision-specific USER_SCRIPT world with messaging disabled. Registration runs for each call. Tools receive an input object and an AbortSignal. The runtime rechecks Task membership, origin, URL, document, host permission and installation integrity. Discovery can return valid tools alongside provider-local issues. After navigation, an update or a tool change, rediscover tools. On OUTCOME_UNKNOWN verify with a read and never replay an uncertain write.

## Package and update

From the repository root, package an already bundled source without executing it:

```bash
pnpm adapter:pack packages/adapter-sdk/template/adapter.json packages/adapter-sdk/template/index.js /tmp/heading-reader.json
```

The output path must not exist. The command bounds input reads, validates UTF-8 and
the shared package schema, and preserves source BOM/line endings. It does not bundle
JavaScript dependencies, fetch remote code, certify safety or install anything.
`@agent-tabset/adapter-sdk` exports `parseAdapterBundle` and
`serializeAdapterBundle` for the same format. A single JSON file is at most 516096
UTF-8 bytes; source is at most 256 KiB. JSON-decoded lone surrogates are rejected so
hashes bind the actual executable text rather than TextEncoder replacement bytes.

In Settings → Adapters, import the JSON package and choose Review adapter.
An existing ID offers Update reviewed adapter with version/hash, host/exclusion and
declared-tool risk differences. Inspect the source and confirm the requested Chrome
site scope. Chrome grants cover all ports and are shared; removing manifest scopes
does not revoke other tasks' grants. Updating preserves enabled/disabled state.
If the installed record changes, review it again. Cancel/permission rejection sends
no update. Source is staged and verified before metadata commits; pre-commit failure
preserves the old installation. A lost write acknowledgement is resolved from the
committed revision. Audit/cleanup failure after commit does not imply rollback.

Updates invalidate existing tool handles. Rediscover before invoking new handles. New source is not executed by the update
itself, and already-running old code may require a page reload. Legacy fixed error
messages can still mention remove/reinstall; reviewed in-place replacement is also
available, including repair of an integrity-failed installation.

## Marketplace distribution design

The marketplace supports independent static
distribution, author submission, immutable releases and human-reviewed handoff. It
reuses this package format; catalog metadata must not be added to the strict manifest.
Native WebMCP sites are directory entries, not installable Adapter packages. The market
website itself is a separate project.

An Adapter package is served unchanged from
`/packages/<adapterId>/<version>/<packageDigest>.json` on the origin a build designates.
The digest in that path is the canonical `packageDigest` from `adapterDigests`, not the
SHA-256 of the downloaded JSON file. Its value is content addressing, not a signature:
the extension recomputes it and requires the package identity and digest to match the
path before anything reaches review. A release must therefore never republish different
bytes under the same adapter ID and version.

Each installed Adapter records where it came from: `marketplace` with the origin and
immutable package path, `local-import`, or `unknown` for a record migrated from before
source tracking. Provenance is bound to the installation revision and deliberately stays
out of `adapterDigests`, because distribution metadata is not executable package content;
changing a package's source is expressed only by a new installation revision. The
manifest `author` string remains an unverified claim inside the package and is presented
as such.

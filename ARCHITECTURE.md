# Architecture

```text
MCP client → stdio Gateway → shared local Hub → authenticated WebSocket
                                                           ↓
                         Chrome service worker → Task → tab group → tabs
                                                           ↓
                                            native WebMCP or reviewed Adapter
```

The [Gateway](apps/gateway/src) exposes 15 MCP tools. Two handle local diagnostics and adapter discovery. The other 13 operate on tasks or tabs. A single Hub multiplexes independently authenticated MCP sessions on one loopback WebSocket. The extension scopes each owner to its Gateway and routes requests and cancellation by connection and request ID. Provider work runs outside serialized state updates, with one operation per task and one activation slot.

The [extension](apps/extension) owns browser state. Its worker validates the caller, current tab group, document and permissions. Discovery returns short-lived tool IDs. The popup previews capabilities, Settings manages global preferences, and the side panel projects task state. The separate review page handles adapter offers.

[Domain](packages/domain) contains platform-independent transitions. [Protocol](packages/protocol) defines validated wire messages and errors. [Adapter SDK](packages/adapter-sdk) provides package tooling. The [plugin](plugins/agent-tabset) contains the bundled Gateway, client manifests and the canonical Skill. Codex resolves its working directory relative to the plugin. Claude Code and CodeBuddy use plugin root variables. The separate [DSH bundle](plugins/dsh-agent-tabset) registers the same stdio Gateway and Skill through the host MCP manager and Skill registry. It resolves files relative to its installed module.

See [security](docs/SECURITY.md), [protocol](docs/PROTOCOL.md) and [product scope](docs/product/PRODUCT.md).

# `@appstrate/mcp-transport`

Thin adapter on top of the official MCP TypeScript SDK
(`@modelcontextprotocol/server` and `@modelcontextprotocol/client`) that lets
Appstrate components register their tools and consume them through the
**Model Context Protocol** wire format with zero bespoke JSON-RPC code.

## Why a wrapper at all?

The official SDK already ships every JSON-RPC primitive, error code, and
in-memory transport we need. Two small impedance mismatches motivated
this package:

1. **JSON Schema input.** Appstrate tool definitions ship raw JSON
   Schema. The SDK's high-level `McpServer.registerTool()` only accepts
   Zod raw shapes — going through it would force a JSON Schema → Zod →
   JSON Schema round-trip on the wire. The low-level `Server` lets us
   pass the descriptor through verbatim.

2. **Eager validation.** The SDK does not enforce
   `inputSchema.type === "object"` at registration time — a malformed
   schema only surfaces as a runtime `tools/call` failure. We catch it
   at registration so misuse fails fast.

## Quick start

### Register tool definitions

```ts
import { createInProcessPair } from "@appstrate/mcp-transport/testing";

const pair = await createInProcessPair([
  {
    descriptor: {
      name: "echo",
      description: "Echoes the input message verbatim.",
      inputSchema: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
      },
    },
    handler: async (args) => ({
      content: [{ type: "text", text: String(args.message) }],
    }),
  },
]);

const result = await pair.client.callTool({
  name: "echo",
  arguments: { message: "hi" },
});
// → { content: [{ type: "text", text: "hi" }] }

await pair.close();
```

### Serve tools over HTTP

A stateless endpoint builds a fresh server per POST. `parseMcpPost` reads the
body once and tells whether a request asked for progress:

```ts
import { parseMcpPost, serveDualEraPost, untrustedOriginRefusal } from "@appstrate/mcp-transport";

// First, ahead of authentication and for every method.
app.use(
  "/mcp",
  async (c, next) => untrustedOriginRefusal(c.req.raw, ["https://app.example.com"]) ?? next(),
);

app.post("/mcp", async (c) => {
  const body = await c.req.arrayBuffer();
  return serveDualEraPost(
    {
      tools,
      serverInfo: { name: "my-server", version: "1.0" },
      options: {}, // resources, prompts, skills, tasks, instructions
      request: c.req.raw,
      body,
      post: parseMcpPost(body),
    },
    logger,
  );
});
```

A tool handler reports progress without risking its result with
`notifyDetached(extra, notification, onError)`, and a client requests it per
call with `callTool(args, { onProgress })` — which also turns the call's
timeout into an idle timeout.

## API surface

### `untrustedOriginRefusal(request, trustedOrigins)`

The Origin rule of the Streamable HTTP transport, for an endpoint to mount ahead
of its authentication. A request whose `Origin` header is present and not in
`trustedOrigins` (`null` included) is answered 403, in a JSON-RPC error without
`id`; any other returns `undefined`. An endpoint no web page calls passes `[]`,
as the sidecar does. The platform mounts it in `applyAuthPipeline`
(`apps/api/src/lib/auth-pipeline.ts`).

### `serveModernPost(post, logger)` / `serveDualEraPost(post, logger)`

One authenticated POST served by the v2 SDK `Server` built from `tools` and
the providers. Each registered descriptor is validated (non-empty name, valid
character set, `inputSchema.type === "object"`) and duplicates are rejected;
a registration error throws to the caller.

- `serveModernPost` serves MCP 2026-07-28 alone (`createMcpHandler`, a 2025
  request refused). The sidecar's `/mcp` (`sandbox/sidecar/mcp.ts`), whose one
  client is the platform's (`run-loop/sandbox-session.ts`, pinned `modern`), is
  served this way.
- `serveDualEraPost` also serves a 2025 request (`isLegacyRequest`, or a body
  that did not parse) on the same server, over a stateless transport that
  answers JSON unless a progress token asks for SSE. The platform's `/api/mcp`
  and its run MCP server (`/api/runs/{id}/mcp`, `apps/api/src/services/run-tools-mcp.ts`,
  which `appstrate run` reaches) are served this way.

Descriptors and results go out verbatim on 2026-07-28. On 2025 the SDK's own
codec carries a 2026-07-28 tool down: an `outputSchema` whose root is not an
object (SEP-2106) is listed wrapped as `{result: <schema>}`, and the tool's
`structuredContent` sent as `{result: <value>}`. The output is validated
against the tool's own schema on either era. A resource provider answers an
unknown resource with `ResourceNotFoundError`, which goes out as `-32602`
with `data.uri` on both eras (the provider contracts: `src/surface.ts`). On
2026-07-28, out-of-band errors are logged: a request the SDK refused (4xx) at
debug, any other as a fault.

**Tasks.** With `options.tasks` (a `TaskStore`), a 2026-07-28 server declares
`io.modelcontextprotocol/tasks` and answers `tasks/get`, `tasks/update` and
`tasks/cancel` from the store. A tool called by a request that declares the
extension receives `extra.createTask(context)` and may return its handle in
place of a result; for any other request `createTask` is absent. The handle is
not checked against the tool's `outputSchema`, which describes the task's own
result once completed: the store must return one that conforms. The store is
built per request, for one caller, and decides what that caller may reach: it
answers `undefined` or `false` for any other task. A 2025 client is neither
offered nor served tasks.

### `createInProcessPair(tools, options?)`

The same server, in-process, with a v2 SDK `Client` connected to it on the
`initialize` handshake over `InMemoryTransport.createLinkedPair()`: returns
`{ client, close }`. For tests, from `@appstrate/mcp-transport/testing`.

### `createMcpHttpClient(url, options?)`

A connected `AppstrateMcpClient` over Streamable HTTP, on the v2 client SDK.
This section is the reference for how it picks a **protocol era**; other
documents link here rather than restate it.

- **Negotiation** is the SDK's `'auto'` mode: a `server/discover` probe in the
  MCP 2026-07-28 shape (stateless; version and identity in each request's
  `_meta` and `MCP-Protocol-Version` header). A result, or an
  `UnsupportedProtocolVersion` (-32022) listing a version both sides speak
  (retried with it), keeps the connection modern. Anything else falls back to
  the 2025 `initialize` handshake.
- **Inconclusive probe**: a probe answered 5xx, or unanswered within 10 s (or
  the caller's `defaultTimeoutMs`, when lower), is no era evidence. The client
  tries `initialize` once. If that fails too, its error is surfaced when it
  says more than the probe did (an auth refusal, a fault of the injected
  `fetch`, a 5xx); otherwise the probe's is, so a transient 5xx stays
  retryable.
- **Legacy verdict cache**: an endpoint (origin and path, without query or
  fragment) found legacy, by the probe or by that fallback, is remembered for
  15 minutes. Its next connects skip the probe; another path on the same host
  is probed on its own, since one host can serve both eras. The key ignores the
  query, so servers told apart only by a query share a verdict.
  The verdict is never renewed by those connects, so a server that upgrades is
  re-probed when it expires. A remembered endpoint that refuses `initialize`
  with a 4xx other than 401/403 is re-probed at once; an outage (refused
  connection, timeout, 5xx) keeps the verdict and surfaces its own error.
- **`era: "modern"`** pins 2026-07-28 (the SDK's pin mode), for a
  first-party server modern by construction: the platform's own `/api/mcp`,
  which the chat reaches in-process, and the sidecar's `/mcp`, which the
  platform reaches through the sandbox. The probe is the whole handshake, under
  the same 10 s bound: a 5xx, a timeout, an auth refusal or a fault of the
  injected `fetch` fails the connect as itself, and a server answering with no
  modern evidence fails it too. `initialize` is never sent, and the verdict
  cache is neither read nor written.

`getProtocol()` says which era was negotiated.

**Tools.** `tools/list` pages are raw requests, never the SDK's `listTools()`
(which answers `[]` to a server advertising no `tools` capability).
`listTools()` walks every page, up to 64, and throws past that, or past 1 000
tools or 8 MiB of descriptors, never a partial list. It answers the usable `tools` and the `excluded` ones, each
with a one-line reason naming what is wrong.

One rule applies in either era. Every reader (the platform's run loop and chat,
the sidecar, the CLI, the server's tool sync) serves or proposes the tools to a
run, whose local tools cross the sidecar's 2026-07-28 `/mcp` and whose model is
handed each input schema.

An entry is kept, verbatim, when it is a `Tool` as that client reads one (the SDK's `ToolSchema`
with the wire's `inputSchema.$schema` string and without `execution`, which
the 2026-07-28 wire deleted: the SDK keeps its per-revision wire schemas
private), its `inputSchema.properties` and `required`, if any, are an object
and an array of strings (JSON Schema's own constraint, which the model
provider may enforce on the whole request) and its `x-mcp-header` declarations
are valid (SEP-2243).

`listTools()` also excludes a tool whose `outputSchema`
does not compile: the SDK would refuse each of its calls. A session that reads
pages alone keeps it, and validates no result.
`_meta` is not judged: sanitising drops one that is not an object. An entry
without a name is skipped.

**Limit: one entry can cost the whole list on 2026-07-28.** On a modern
connection the SDK checks the page against its wire schema before any entry
is read, so a page holding one entry whose `inputSchema` root is not
`type: "object"`, or whose `outputSchema` is not a JSON object (`true`, a
string), fails `listTools()` as a whole: a host lists no tool of that server.
The error is the SDK's `InvalidResult`, whose message names the entry at fault
(`invalidResultOf` quotes it in one bounded line). On a 2025 connection (every
stdio, HTTP+SSE and in-process one is), the page is read entry by entry, and
such an entry is excluded alone.

A cursor is opaque, the empty string included: the walk reads only whether a
page names one. The list ends at a page without `nextCursor`, at one that
holds entries and brings no new name, which is left out, or at an empty one that
names the cursor it was read with: a server that writes `nextCursor: ""` on its
last page answers the empty cursor with its first page again. It also ends where
the server refuses an empty cursor as invalid params (-32602); any other refused
page fails the list. `listSkills()` and `listPrompts()` follow the same walk,
exported as `walkPages`.

A modern call mirrors the parameters its tool declares with `x-mcp-header`
(SEP-2243), so it needs that declaration. The session learns it from any
listing: `listToolsPage()` adds its page's tools, `listTools()` replaces the
whole set in one swap once the walk ends (a failed walk leaves it untouched, a
call made mid-walk sees the previous one). A session that lists nothing is
handed it with the call: `callTool(..., { headerParameters })`, the tool's
`headerParameters(inputSchema)`, taken before sanitising. A `HeaderMismatch`
(-32020) on a modern call, its declaration missing or stale, lists the tools
within the bounds above and resends the call once. On a legacy connection
nothing is mirrored, and -32020 is the server's own error, never resent.

From its first `listTools()`, a session also validates each result against the
`outputSchema` its tool was listed with, through the SDK's own validator (one
engine per schema: two tools may declare the same `$id`), in both eras. A session that only reads pages, or lists nothing, validates none.

Credentials and egress belong to the injected `fetch` (the credential proxy):
the SDK is never given an auth provider and leaves redirects to it. A fault
the injected fetch throws during the connect comes back as itself.

For `resources/read`, the HTTP client counts bytes as they arrive. A POST response may carry
up to 48 MiB, including the JSON envelope and base64. The same limit applies to each event
on a shared SSE connection, so independent reads can continue for the life of the session.
Each read fetches the current resource. The client does not retain resource bodies between calls.

### `connectMcpClient(transport, options?)` / `wrapClient(client, transport)`

The same `AppstrateMcpClient` surface on the v2 client SDK over any other
transport: `connectMcpClient` connects over a non-HTTP one (stdio, the
`SubprocessTransport`) on the SDK's default `initialize` handshake, and `wrapClient`
wraps a `Client` already connected (an in-process pair). Tools are listed and
called as above, on the era the connection negotiated.

### `exposeTool(tool, { integrationId, namespace, isTaken })`

Turns a listed third-party tool into the one its host serves: named
`{namespace}__{name}`, sanitised (`sanitiseToolDescriptor`), stamped with its
integration. It answers `name_collision` instead when no free name is left.

The model reads the `inputSchema` the server wrote, its descriptions bounded
and each `pattern` restated in its `description`: a provider refuses the whole
request over a regular expression outside the dialect it supports. The server
validates the arguments (MCP: servers MUST validate all tool inputs). Before the
call, the agent loop converts them (`"10"` to `10`, a lone value to a list) and
checks them by the part of that schema it reads
(`packages/runner-pi/src/mcp-forward.ts`):

- types, enumerations, bounds, required names, properties, map values and list
  items, at any depth;
- a union of one schema and `null`; of any other union, the types alone;
- a `$ref` to a definition under the root's `$defs` or `definitions`, alone in an
  `allOf` included, for a bounded number of references in a row.

The rest is left to the server, unconverted: any other `$ref` or `allOf`, a union
beside `properties` or `items`, `items` without a `type`, `patternProperties`,
`prefixItems`, `pattern`, `format`.

Both schemas share 8 KiB. A tool over it is degraded, never dropped, and
`reduced` names the steps taken:

1. `output_schema`: the `outputSchema` is removed.
2. `schema_documentation`: the input schema loses its documentation keywords.
3. `input_schema`: an input schema still over the bound becomes
   `{ type: "object" }`, and the tool's description says so.

The definition was judged when its page was read: a host reports a
`listTools()` exclusion as `invalid_definition`, its reason as the `detail`.
Sanitising only drops, truncates or strips, so what it emits is still a
definition the rule keeps. The sidecar's `McpHost` and the CLI's
`run --local` go through it; a host's own tools do not.

### `@appstrate/mcp-transport/testing`

Fake servers of each era as `Request → Response` handlers, for consumer
tests: `legacyMcpHandler` (this package's server on its 2025 leg; stateless
unless `stateful`, JSON unless `sse`), `modernMcpHandler` (written from the
2026-07-28 spec; `legacy` makes it dual-era, `refuseFirst` answers -32022
first), both paginating by `pageSize`, `inProcessTransport`, `handlerFetch`,
and `forgetProtocolEras()` to reset the per-endpoint era cache between tests.
`modernMcpRequestInit(method, params, options)` is the 2026-07-28 request a
test sends a server of its own (`_meta` and the mirrored headers), and
`compileOutputSchema` the engine a tool's `structuredContent` is checked with.

### Re-exports from the SDK

The errors a provider throws and the types it returns, from the v2 SDK, so a
consumer needs no dependency of its own on it:

```ts
import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError } from "@appstrate/mcp-transport";
import type { CallToolResult, ReadResourceResult, Tool } from "@appstrate/mcp-transport";
```

A `ProtocolError` a handler throws reaches the client with its code, message
and `data` on either era; any other error is an internal error (-32603). For
anything else, import from `@modelcontextprotocol/server` or
`@modelcontextprotocol/client` directly.

### Other exports

| Export                                                      | Use                                                                    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------- |
| `SubprocessTransport`                                       | stdio transport to a child MCP server, with line, rate and stderr caps |
| `sanitiseToolDescriptor`, `stripReservedResultMeta`         | What a third party's descriptor or result loses before it is relayed   |
| `toolDefinitionFingerprint`                                 | Fingerprint of a listed tool, computed before sanitising               |
| `scrubSecretMaterial`                                       | Redacts secret-looking material from an error message                  |
| `withConnectionParam`, `connectionSelectionMessage`         | The parameter by which a call selects one of several connections       |
| `UPSTREAM_META_KEY`, `markRelayedResult`, `isRelayedResult` | The `dev.appstrate/*` result markers (`docs/architecture/SIDECAR.md`)  |
| `mcpFetch`                                                  | A `fetch` for an MCP client transport                                  |

`src/index.ts` is the authoritative surface. The package is private to the
workspace.

Apache-2.0

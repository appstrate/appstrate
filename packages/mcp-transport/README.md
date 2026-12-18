# `@appstrate/mcp-transport`

Thin adapter on top of the official `@modelcontextprotocol/sdk` that lets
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
import { createInProcessPair } from "@appstrate/mcp-transport";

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

### Build a Server without an in-process client

When you need to expose tools over an HTTP/stdio/subprocess transport,
use `createMcpServer()` directly:

A stateless endpoint builds a fresh pair per request. `parseMcpPost` reads
the body once and tells whether a request asked for progress; answer JSON
unless it did, and let `serveStatelessPost` serve it — it closes the pair at
once for JSON, and only once the stream is over for SSE:

```ts
import { createMcpServer, parseMcpPost, serveStatelessPost } from "@appstrate/mcp-transport";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

app.post("/mcp", async (c) => {
  const body = await c.req.arrayBuffer();
  const post = parseMcpPost(body);
  const server = createMcpServer(tools, { name: "my-server", version: "1.0" });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: !post?.requestsProgress, // SSE only when progress was asked for
  });
  const request = new Request(c.req.url, { method: "POST", headers: c.req.raw.headers, body });
  return serveStatelessPost(server, transport, request, post);
});
```

The platform's run-tools server (`apps/api/src/services/run-tools-mcp.ts`)
serves POSTs this way, on the 2025 era only. `serveDualEraPost` serves both eras
from one surface: 2025 requests this way (`serveAuthenticatedStatelessPost`),
2026-07-28 ones on the v2 SDK's `createMcpHandler`; the platform's MCP module
router and the sidecar's `/mcp` (`runtime-pi/sidecar/mcp.ts`) serve through it. A tool handler reports progress without risking its
result with `notifyDetached(extra, notification, onError)`, and a client
requests it per call with `callTool(args, { onProgress })` — which also turns
the call's timeout into an idle timeout.

## API surface

### `createMcpServer(tools, info?)`

Builds an SDK `Server` with `tools/list` + `tools/call` handlers wired to
the supplied registry. Validates each descriptor (non-empty name, valid
character set, `inputSchema.type === "object"`) and rejects duplicates.

It is the 2025 binding (v1 SDK, `initialize` handshake), and carries tools of
the 2026-07-28 model down to that wire (`legacy-era.ts`): an `outputSchema`
the 2025 `ToolSchema` refuses (a root `type` other than `"object"` —
`["null","object"]`, `"array"`, a bare `oneOf` — or malformed `properties` /
`required`) is listed as `{type: "object", properties: {result: <schema>},
required: ["result"]}`, its same-document `$ref`s rebased under
`/properties/result`, and that tool's `structuredContent` sent as
`{result: <value>}`, as is any non-object `structuredContent`. `content` is
untouched. The output is validated against the tool's own schema before the
wrap, on either era.

### `serveDualEraPost({ tools, serverInfo, options, request, body, post }, onError)`

One authenticated POST, served on the era it speaks from one surface: a 2025
request (`isLegacyRequest`, or a body that did not parse) by `createMcpServer`
on `serveAuthenticatedStatelessPost`, a 2026-07-28 one by the v2 SDK's
`createMcpHandler`, which serves descriptors and results verbatim. `onError`
receives what the modern leg reports, with the HTTP status it answered;
`isRequestRejection(status)` tells a refused request (4xx) from a fault.

### The era-neutral surface

`createMcpSurface` (`src/surface.ts`, not exported) is what both bindings
share: the capabilities, instructions and one handler per MCP method name
(`tools/list`, `resources/read`, `skills/get`, ...; resources, prompts and
skills only when their provider is given), with descriptors validated and
duplicates rejected. `createMcpServer` registers it on the v1 SDK through the
2025 translation, `serveDualEraPost`'s modern leg on the v2 SDK verbatim.

### `createInProcessPair(tools, options?)`

Convenience: returns `{ server, client, close }` where both halves are
already connected via `InMemoryTransport.createLinkedPair()`. Used for
first-party tools where subprocess overhead is unjustifiable.

### `createMcpHttpClient(url, options?)`

A connected `AppstrateMcpClient` over Streamable HTTP, on the v2 client SDK
(`@modelcontextprotocol/client`). This section is the reference for how it
picks a **protocol era**; other documents link here rather than restate it.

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
  which the chat reaches in-process. The probe is the whole handshake, under
  the same 10 s bound: a 5xx, a timeout, an auth refusal or a fault of the
  injected `fetch` fails the connect as itself, and a server answering with no
  modern evidence fails it too. `initialize` is never sent, and the verdict
  cache is neither read nor written.
- **`era: "legacy"`** skips the probe, for a first-party server legacy by
  construction: the sidecar's `/mcp`, and the platform's run-tools server
  the CLI reaches. It neither reads nor writes the verdict cache either.

`getProtocol()` says which era was negotiated.

**Tools.** `tools/list` pages are raw requests, never the SDK's `listTools()`
(which answers `[]` to a server advertising no `tools` capability), read
entry by entry: an entry without a name or an object `inputSchema` is
dropped, never the page. On a modern connection the SDK checks the page's
wire shape first, so there an entry whose `inputSchema` is not
`type: "object"` or whose `outputSchema` is not an object still fails the
page.
`listTools()` walks every page, up to 64, and throws past that. On a modern
connection a tool with an invalid `x-mcp-header` is excluded and reported
through `onWarning`. A server repeating its cursor throws too, never a
partial list. The definitions of the session's last complete `listTools()`
are handed to each `callTool`, installed in one swap once the walk ends: a
failed walk leaves them untouched, a call made mid-walk sees the previous set,
and `listToolsPage()` only reads. The SDK validates the output against the
tool's `outputSchema` in both eras, and on a modern connection mirrors
`x-mcp-header` parameters. A modern call made before any listing gets both
only through the SDK's own recovery, so list first (current consumers do). A
tool whose `outputSchema` cannot compile is refused before the call is sent. A
`HeaderMismatch` (-32020) on a modern call refreshes the list and resends the
call once. On a legacy connection -32020 is the server's own error and is
never resent.

Credentials and egress belong to the injected `fetch` (the credential proxy):
the SDK is never given an auth provider and leaves redirects to it. A fault
the injected fetch throws during the connect comes back as itself.

For `resources/read`, the HTTP client counts bytes as they arrive. A POST response may carry
up to 48 MiB, including the JSON envelope and base64. The same limit applies to each event
on a shared SSE connection, so independent reads can continue for the life of the session.
Each read fetches the current resource. The client does not retain resource bodies between calls.

`wrapClient(client, transport)` gives the same surface over a connected v1
SDK `Client`: in-process pairs, stdio subprocesses, the HTTP+SSE transport.
Their servers are 2025-era by construction. `listTools()` walks the pages
there too, read entry by entry as above rather than by the v1
`ListToolsResultSchema`. A call keeps any `structuredContent` (an object or
not, as MCP 2026-07-28 allows) and validates it against the definitions of
the last complete walk with the v2 SDK's validator; a tool whose
`outputSchema` cannot compile is refused before the call, as on the HTTP
client.

### `exposeTool(tool, { integrationId, namespace, isTaken })`

Turns a third-party tool into the one its host serves: sanitised
(`sanitiseToolDescriptor`, which leaves an `outputSchema` of any root shape
as it is, descriptions aside), named `{namespace}__{name}`, stamped with its
integration. It answers an exclusion instead when no free name is left
(`name_collision`) or when no client could use the definition
(`invalid_definition`, with a one-line `detail`): an `inputSchema` whose root
is not `type: "object"`, an `outputSchema` that is not a JSON object or does
not compile with the validators of both SDKs. The sidecar's `McpHost` and the
CLI's `run --local` go through it; a host's own tools do not.

### `@appstrate/mcp-transport/testing`

Fake servers of each era as `Request → Response` handlers, for consumer
tests: `legacyMcpHandler` (v1 SDK, stateless), `modernMcpHandler` (written
from the 2026-07-28 spec; `legacy` makes it dual-era, `refuseFirst` answers
-32022 first), both paginating by `pageSize`, `handlerFetch`, and
`forgetProtocolEras()` to reset the per-endpoint era cache between tests.

### Re-exports from the SDK

```ts
import { McpError, ErrorCode } from "@appstrate/mcp-transport";
import type { CallToolResult, Tool } from "@appstrate/mcp-transport";
```

For everything else — server transports, request schemas — import directly
from `@modelcontextprotocol/sdk` (the server side stays on v1).

## Stability

Public API is stable across minor versions. Breaking changes land behind
a major version bump.

## License

Apache-2.0

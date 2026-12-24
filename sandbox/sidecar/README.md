# Sidecar — the gateway of a run's sandbox

A small Hono server, one per sandbox. The platform runs the agent loop in its own process and reaches the sandbox only through the sidecar's control port: the readiness of the run's local integrations, their tools over the **Model Context Protocol** (Streamable HTTP, stateless, protocol 2026-07-28), the run's workspace, and the call journal. The sidecar holds the local integrations' credentials, spawns their MCP servers as runners, and owns each runner's egress. Under the docker sandbox backend it is its own container on the run's private bridge network; in the Firecracker guest it is a process next to its runners.

The sidecar serves **local** integrations only (`source.kind: "local"`, an MCP server it spawns). The platform serves everything else in its run loop: a remote MCP server, a serverless (`none`) integration, every `api_call` / `api_upload` tool, and the `@appstrate/platform` tools (`apps/api/src/services/run-loop/tool-sources/`). The platform starts a sandbox with its local specs only, each reduced to what the sidecar reads (`SidecarIntegrationSpec`, `@appstrate/core/sidecar-types`).

## HTTP surface

The control port's HTTP surface is intentionally small, and **authentication is deny-by-default across the whole of it**. An `app.use("*")` middleware in [`app.ts`](./app.ts) is registered before every route — and before the `mountMcp` call at the bottom of `createApp`, which is how `/mcp` is covered — and refuses any request that does not present the sandbox's sidecar token on the `x-appstrate-sidecar-auth` header (`SIDECAR_AUTH_HEADER`, [`packages/core/src/sidecar-types.ts`](../../packages/core/src/sidecar-types.ts)).

The refusal is a bare `401 { "error": "unauthorized" }`: no `WWW-Authenticate` challenge and no hint about which half failed, because the only legitimate caller — the platform — minted the token and has nothing to negotiate. The comparison is constant-time and fails closed on both halves — an absent header AND an unconfigured sidecar are each a refusal, so a sidecar with no token answers nobody; `SIDECAR_AUTH_TOKEN` is required at boot.

`GET /health` is the single exemption: the platform polls it before it holds a session, and it discloses one bit (the process answers).

**The sidecar token is NOT the run token** and carries none of its authority. The platform mints it per sandbox, hands it to the sidecar as `SIDECAR_AUTH_TOKEN`, and presents it on every call; it asserts exactly one thing: "I am the platform talking to this sandbox".

It exists because the per-run Docker network is not the boundary. `integration-runtime-adapter-docker.ts` attaches every third-party integration runner to the same bridge, so a peer on the network is not necessarily the platform: without the token a runner could call another integration's tools or read the workspace with one `curl`.

The check is deny-by-default rather than per-route opt-in: every route, and any route added later, is protected without declaring it.

Nothing runner-facing lives on this app — the per-connection egress / MITM listeners, the transparent plane, the DNS responder and a `network: "proxy"` runner's forward proxy are their own listeners; the CONNECT, transparent-splicer, MITM and forward-proxy listeners check the connecting peer instead of a token, and the DNS responder answers anyone with the sidecar's IP, which grants nothing (`docs/architecture/SIDECAR.md` → "Runner egress allowlist"). Before the token, every route checks the `Host` header ([`control-host.ts`](./control-host.ts), DNS-rebinding defence), and `/mcp` refuses a request that carries an `Origin` header (`403`).

- `GET /health` — Liveness, and the only unauthenticated route. Returns `200 { status: "ok" }`.
- `GET /integrations?wait_ms=` — The readiness report ([`integrations-readiness.ts`](./integrations-readiness.ts)): each spec `starting`, `ready` with the tools it exposes and their definition fingerprints, or `failed` with its (scrubbed) error. `wait_ms` holds the answer until no spec is starting, bounded by `SIDECAR_LONG_POLL_MAX_MS`. A connection's report is bounded (`OBSERVED_TOOLS_MAX_COUNT`, `OBSERVED_TOOLS_MAX_BYTES`).
- `POST /mcp` — JSON-RPC entrypoint mounted by `mountMcp` ([`mcp.ts`](./mcp.ts)), on MCP 2026-07-28 only (`server/discover`, never `initialize`). Per-request transport, no session affinity. Any other method answers `405`.
- `GET|PUT /workspace/file`, `GET /workspace/list` — the workspace gateway ([`workspace-gateway.ts`](./workspace-gateway.ts)).
- `POST /calls/flush` — sends the run's queued call journal to the platform and answers `204` once the queued journal has been sent or dropped (drain deadline). The platform calls it before it finalizes the run, since it takes the journal only while the run is `running` ([`call-reporter.ts`](./call-reporter.ts)).

A connect run's sidecar serves a different app on the same port: `GET /health` and `GET /connect/result?wait_ms=` ([`connect-result.ts`](./connect-result.ts)), behind the same token (below).

The launch configuration arrives in environment variables, read once at boot ([`env.ts`](./env.ts)): the run token and platform URL, the sidecar token, `INTEGRATIONS_TO_SPAWN_JSON` (the local specs), `SIDECAR_WORKSPACE_JSON` (where the run's workspace is, for the gateway and the runners that mount it), `SIDECAR_RUNNER_RESOURCES_JSON` (the sized runner's run size), `SIDECAR_NAMESPACES`, `SIDECAR_MAX_LIFETIME_SECONDS`, `PROXY_URL` (the upstream a `network: "proxy"` runner's forward proxy chains to) and `EGRESS_ALLOW_INTERNAL_HOSTS`. A malformed one stops the sidecar before it listens, with one exception: `INTEGRATIONS_TO_SPAWN_JSON` is read after the control port is open, and an unreadable one is the error `GET /integrations` answers. There is no runtime configuration endpoint.

## Local runners

Integrations boot in the background, so the control port answers at once: `GET /integrations` reports each spec as it settles and `/mcp` lists the tools registered so far. Each connection prepares on its own — its credentials fetch, its bundle fetch (`/internal/integration-bundle/…`), the runner's spawn and the MCP connect — and registers in launch order.

The runtime adapter is chosen by `INTEGRATION_RUNTIME_ADAPTER`, which the sandbox backend pins: `docker` (one container per runner, [`integration-runtime-adapter-docker.ts`](./integration-runtime-adapter-docker.ts)) or `process` (the Firecracker guest: a subprocess under a uid of its own through a setuid wrapper, [`integration-runtime-adapter-process.ts`](./integration-runtime-adapter-process.ts)). The runner never reads a credential from the platform:

- **Delivery** — at boot the sidecar fetches the connection's credentials (`GET /internal/integration-credentials/{id}`, run token) into one credentials source per connection ([`integration-credentials-source.ts`](./integration-credentials-source.ts)). An auth delivered as `env` or `files` reaches the runner at spawn; one delivered over `http` is injected into the runner's outbound requests by a per-runner MITM listener ([`integration-mitm-listener.ts`](./integration-mitm-listener.ts)), on the hosts its `authorized_uris` allows, under the run's CA.
- **Refresh** — an upstream `401` on an injected credential, or a runner tool result flagged `_meta["dev.appstrate/credential"].status: "rejected"`, asks the platform to refresh it (`POST …/refresh`, the rejected revision named); a `connect.tool` auth re-mints its session through its login tool instead. Refreshes are deduplicated and cooled down per auth. A `410` means the connection needs reconnecting.
- **Egress** — each runner reaches the network only through listeners of its own: the CONNECT / `http://` egress listener, the MITM listener and the transparent plane, held to the integration's declared URIs, or, for a `network: "proxy"` runner, a forward proxy to any public destination ([`forward-proxy.ts`](./forward-proxy.ts)), which logs each `host:port` it dials (`forward proxy event`). Every one refuses internal addresses (private and link-local ranges, metadata, the platform, the sidecar's listeners) and pins resolved names against rebinding; `EGRESS_ALLOW_INTERNAL_HOSTS` exempts the hosts an operator lists ([`ssrf.ts`](./ssrf.ts)). A refusal a listener answers itself carries RFC 9209 `Proxy-Status: appstrate-sidecar; error=…`: `http_request_denied` (not authorized, or another runner), `destination_ip_prohibited` (an internal address), `dns_error` (the name did not resolve). The rules: `docs/architecture/SIDECAR.md` → "Runner egress allowlist".
- **Call journal** — every upstream call the sidecar dispatches for an integration is queued and POSTed in batches to `/internal/integration-calls` ([`call-reporter.ts`](./call-reporter.ts)), the tool and whether it failed included for a local MCP server's `tools/call`, best-effort, drained at `/calls/flush` and before the sidecar exits. Named by a run sharing the sandbox, the flush drains that run's records alone: it has ended, and the others' stay queued.

## MCP tools

[`McpHost`](./mcp-host.ts) aggregates the run's local MCP servers; `/mcp` advertises their tools, each namespaced as `{namespace}__{tool}`. It serves every tool its servers list with a usable definition, whichever run asks: the platform decides which of them each run is given. A listed tool it cannot serve is reported with its reason (`unavailable_tools`). A run sharing the sandbox names itself on each request with its own run token ([`calling-run.ts`](./calling-run.ts)), and its calls are journaled with it. Every descriptor passes through `sanitiseToolDescriptor` (hidden-Unicode strip, length caps, Full-Schema-Poisoning recursion, first-party `_meta` markers stripped) before it is advertised.

A tool's result is answered whole: what of it a model reads is each run's to budget, on the platform (`largeResultFinisher`, `@appstrate/runner-pi`). A `resource_link` of a result is read from the runner that returned it, before the call is answered, and replaced by the `resource` blocks it reads as ([`linked-resources.ts`](./linked-resources.ts)): nothing but the sidecar reaches that runner, and `/mcp` serves no resource. A resource that cannot be read, or with which the result would weigh over `SIDECAR_TOOL_RESULT_MAX_BYTES`, is replaced by a text saying why. An answer of a runner over 1 MiB, a result or a resource, is a JSON-RPC error of that request alone: the runner and its other calls go on.

| Knob / constant                  | Default | Purpose                                                                                                                                                                                                                                                            |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SIDECAR_MAX_MCP_ENVELOPE_BYTES` | 16 MB   | Cap on one JSON-RPC request to `/mcp`.                                                                                                                                                                                                                             |
| `SIDECAR_TOOL_RESULT_MAX_BYTES`  | 2 MiB   | Most a tool result weighs with the resources it links to. In `@appstrate/core/sidecar-types`, from which the platform sizes what it reads of one exchange; not settable.                                                                                           |
| `API_CALL_TIMEOUT_MS`            | 30 s    | Deadline of each upstream exchange the sidecar's listeners relay (MITM, egress), body included; on the forward proxy's HTTP leg an idle socket timeout, not a deadline. Compiled into `@appstrate/afps-runtime/resolvers`, shared with the platform, not settable. |

## Workspace gateway

`GET|PUT /workspace/file` and `GET /workspace/list` are the platform's file access to the run's workspace ([`workspace-gateway.ts`](./workspace-gateway.ts)). Every path goes through one rule first (relative, `/`-separated, no `..`, no NUL, bounded in bytes and depth), then a backend:

- `docker-archive` (docker sandboxes): reads and writes through the engine's archive API on the workspace holder container; listings walk the sidecar's read-only mount of the volume.
- `local` (the Firecracker guest): a directory of the sidecar's filesystem, walked one component at a time through `/proc/self/fd`, `O_NOFOLLOW`, so a component swapped for a symlink is never followed.

A symlink, a FIFO, a device, a file with a second hard link, and a directory or file the sidecar may not open (one the runner made private) are refused; a listing skips what it may not read and answers `truncated`. Transfers stream both ways, bounded by `WORKSPACE_GATEWAY_LIMITS`.

## Lifetime

One termination path ([`lifetime.ts`](./lifetime.ts)) — drain the call journal, tear down the runners and listeners, exit — shared by `SIGTERM`, the lifetime deadline (`SIDECAR_MAX_LIFETIME_SECONDS`, a timer armed once at boot, so a sidecar whose platform is gone still exits) and a connect run whose result was read. Drain and teardown are bounded together; past the bound the process exits anyway. An exited sidecar is what the platform's orphan sweep reclaims.

## Connect mode

When `CONNECT_LOGIN_JSON` is set, the sidecar runs one local integration's `login` tool once (`runConnectOnce`) and serves the outcome on `GET /connect/result?wait_ms=`: `{ sealed }`, the captured credential bundle sealed under the per-connect-run key the launcher handed it (`CONNECT_RESULT_KEY`), or `{ error }`, scrubbed. `/mcp` is never started.

## What lives outside this README

- Sidecar lifecycle, network isolation, the egress rules and the reserved `dev.appstrate/*` `_meta` vocabulary: [`docs/architecture/SIDECAR.md`](../../docs/architecture/SIDECAR.md).
- Integration auth modes (`oauth2` / `api_key` / `basic` / `mtls` / `custom` — AFPS §7.2) and the `auths.{key}.delivery.{http | env | files}` injection contract: `@appstrate/connect`.
- `api_call`, `api_upload`, remote MCP servers and the platform tools: the platform's run loop, `apps/api/src/services/run-loop/tool-sources/`.

# AFPS Integrations — Runtime

An _integration_ is a package that lets an agent reach a third-party service. A _connection_ is one stored credential for it. This page says how a run turns the integrations its agent declares into tools, which connections it uses, how the credential reaches the service, and what is recorded. The wire format of the manifest is the [AFPS specification](https://github.com/afps-spec/afps-spec/blob/main/spec.md).

Where an integration's tools are served depends on its `source.kind`:

| `source.kind` | Served by                                    | Sandbox |
| ------------- | -------------------------------------------- | ------- |
| `local`       | A runner spawned by the run's sidecar        | yes     |
| `remote`      | The platform, as an MCP client of the server | no      |
| `none`        | The platform, as `api_call` / `api_upload`   | no      |

The sections are:

1. local runners: spawn, announcement, credential injection;
2. scopes and tool selection;
3. remote MCP servers, and connection variables;
4. the shared workspace, and `INTEGRATION.md`;
5. the connection model: which connections a run uses;
6. the platform credential proxy, the call journal and usage, for calls made outside a sandbox.

The sidecar's own protocol and the egress rules are in [`SIDECAR.md`](./SIDECAR.md).

## AFPS Integrations runtime (env-delivery + container-per-integration)

AFPS integrations with `source.kind: "local"` declare their MCP server inline — `source.server = { type, entry_point, mcp_config, tools? }` — and ship the server payload (`server/**`) inside the integration archive, next to `manifest.json` and the optional `INTEGRATION.md`; there is no separate server package.

`source.server.type` (`node` | `python` | `binary` | `uv`, MCPB-vocabulary values) and `entry_point` (snake_case per AFPS §3.4, a path inside the integration archive) determine the runtime image.

The Bun runtime is selected with `type: "node"` (MCPB's `type` enum has no `bun`) plus an Appstrate `_meta["dev.appstrate/mcp-server"].runtime: "bun"` override on the integration manifest, read by `integration-spawn-resolver`.

The platform validates the agent's `dependencies.integrations[id]`, looks up the installed package + each `integration_connections` row the run's snapshot bound to it, decrypts each credential blob, and builds one `spawnEnv` per connection from `manifest.auths.{key}.delivery.env` (`apps/api/src/services/integration-spawn-resolver.ts`), on top of the literal `source.server.mcp_config.env` (`getLocalServerEnv`; `delivery.env` wins on conflict).

The resolved spawn plan is serialized into `INTEGRATIONS_TO_SPAWN_JSON` on the sidecar container's env at create time — the sidecar fetches each integration archive via the internal `GET /internal/integration-bundle/:scope/:name[?version=]` endpoint (authenticated with the run token, dep + activation double-check) so we don't fight Linux env-var size limits.

The sidecar's `integrations-boot.ts` then spawns one MCP server **per spawn spec — i.e. per BOUND CONNECTION**, one per integration in the ordinary single-connection case — in its own runner container:

```
sidecar (Bun, +docker-cli, /var/run/docker.sock mounted, runs as root)
  ├─ readIntegrationSpecsFromEnv()                  ← INTEGRATIONS_TO_SPAWN_JSON
  ├─ selectIntegrationRuntimeAdapter()              ← INTEGRATION_RUNTIME_ADAPTER (pinned by the sandbox
  │                                                    backend; no auto-detection)
  ├─ adapter.prepare(runId)                         ← returns { listenerBindHost, proxyUrlFor(port) }
  │
  ├─ for each spec:
  │     ├─ fetchBundleBytes()                       ← platform /internal/integration-bundle/...
  │     ├─ extractBundle() → /tmp/afps-integ-{ns}-XXX/  ← fflate unzip in-sidecar
  │     ├─ binary only: chmod 0755 <entry_point>        ← archive modes ignored
  │     ├─ adapter.spawn({ runId, spec, bundleRoot, mitm })
  │     │     ── docker adapter ──
  │     │     RUNNER_IMAGE_<TYPE> env, else appstrate-mcp-runner-<type>:latest
  │     │     limits below are the default; the `sized` runner gets the run's memory,
  │     │     cpus and 256 pids instead
  │     │     docker create --rm -i --cap-drop ALL --memory 256m --pids-limit 128 \
  │     │
  │     │         --network appstrate-exec-<runId> -e <spawnEnv...> \
  │     │         --label appstrate.run=$RUN_ID --label appstrate.managed=true \
  │     │         <image> /bundle/<entry_point>
  │     │     docker cp /tmp/afps-integ-{ns}-XXX/. <id>:/bundle/
  │     │     docker cp <ca.pem> <id>:/tmp/appstrate-ca.pem      ← MITM only
  │     │     → SubprocessTransport(["docker","start","-ai",<id>])
  │     │     ── process adapter (Firecracker guest / tests) ──
  │     │     HOST_INTERPRETER_BY_TYPE[server.type]:
  │     │       node → "node", python → "python3 -u", binary → exec entry directly
  │     │     → SubprocessTransport({ command: $APPSTRATE_RUNNER_EXEC,
  │     │         args: [--workspace?, <pool uid>, command, ...args], cwd, env: { ...spawnEnv, ...mitmEnv } })
  │     ├─ Client.connect → initialize → tools/list   ← MCP handshake
  │     └─ McpHost.register({ namespace, client })    ← tools exposed to the agent as {ns}__{tool}
  │
  └─ on shutdown: close MCP clients → adapter.shutdown() → close MITM listeners → unlink CA file
```

Key invariants:

- **Sidecar minimal by design**: no `node`, no `python`, no `bun` baked in. Adding a new language is one `sandbox/runners/<lang>/Dockerfile` + one entry in `DEFAULT_RUNNER_IMAGE_BY_TYPE` (in `integration-runtime-adapter-docker.ts`) — the sidecar image doesn't grow.
- **Bun runtime via `_meta` (MCPB-vocabulary `server.type` preserved)**: MCPB's `server.type` enum is `node|python|binary|uv` — no `bun`. `source.server` on the integration manifest is AFPS-native with MCPB-vocabulary fields (`type` / `entry_point` / `mcp_config` / `tools`) — NOT a strict-MCPB manifest.

  A bun-native server therefore keeps `source.server.type: "node"` and declares the real runtime under the integration manifest's `_meta["dev.appstrate/mcp-server"].runtime: "bun"`. `integration-spawn-resolver` reads the override (`getMcpServerRuntime` in `@appstrate/core/mcp-server`) and falls back to `source.server.type` when absent — so the effective runtime drives both `HOST_INTERPRETER_BY_TYPE["bun"]` (process mode, host subprocess, no Docker) and `DEFAULT_RUNNER_IMAGE_BY_TYPE["bun"]` (docker mode, dedicated `appstrate-mcp-runner-bun` container with full cgroup/cap-drop/network isolation).

  There is deliberately NO in-process-bun-inside-the-docker-sidecar path: the sidecar runs as root with the Docker socket mounted when integrations are present, so running third-party bun code in its process tree would hand it root + socket → host-escape surface. Containerising bun in tier 3 keeps the security boundary intact.

- **Pluggable runtime adapter** (`integration-runtime-adapter.ts`): the sidecar's `bootIntegrations` is backend-agnostic. `selectIntegrationRuntimeAdapter()` picks the adapter purely by `id` from `INTEGRATION_RUNTIME_ADAPTER` — **no availability probing / auto-detection**.

  The sandbox backend that launches the sidecar pins it (Docker pins `docker`, Firecracker pins `process`). Each adapter owns: how to spawn the runner, what host the MITM listener should bind to (`listenerBindHost`), what URL the runner uses to reach it (`proxyUrlFor(port)`), where the CA cert lands inside the runtime, and how to tear down.

  A new backend is one new `integration-runtime-adapter-<id>.ts` that calls `registerIntegrationRuntimeAdapter({ id, create })`, plus the backend that launches it pinning that id — nothing in `integrations-boot.ts` changes.

- **Docker socket gated by need**: `sidecarSocketOverrides` (`services/orchestrator/docker-run-resources.ts`) binds `/var/run/docker.sock` and sets `user: "0:0"` only when the sidecar has a runner to spawn or a workspace to serve; otherwise it keeps the image's `nobody:nobody` user with no socket.
- **Bundle delivery is HTTP, not env**: `INTEGRATIONS_TO_SPAWN_JSON` carries only manifest metadata + decrypted spawn env. The integration archive (potentially several MB) ships out-of-band via `GET /internal/integration-bundle/:scope/:name[?version=]`.
- **The integration resolves to ONE concrete version — manifest and bytes never skew**: the manifest and the server payload live in the same archive, and the run freezes the integration version (`runs.resolved_integration_versions`). `integration-spawn-resolver` stamps the frozen version onto `spec.manifest.server.version`; the sidecar forwards it as `?version=…`, and the route requires it to equal the frozen one.

  Three cases: a **system** integration is served from the boot registry (no version; `?version=` refused); a **published** version is served from that exact version's archive; an integration the run froze on its **draft** (`dependency_overrides[id] = "draft"`) is served from the draft files (no version; `?version=` refused). For any other integration the route rejects a `?version=` that differs from the frozen one rather than serving whatever is newest, so the skew cannot reopen through the byte route.

  An unsatisfiable pin, or a local integration whose archive carries no runnable server, **skips the integration with a loud structured warning** (`local_server_not_runnable`) rather than silently running on whatever bytes are latest.

  Authorisation: the run's agent declares that local integration (active in the run's space), or — for an ephemeral connect run, which has no `runs` row — the launcher-published grant `{ integrationId, version }`.

- **Auto-cleanup**: `docker create --rm` auto-removes the container when stdio closes; the docker adapter's `shutdown()` is the explicit-kill belt-and-suspenders path for misbehaving servers; orphan reaper sweeps anything missed by `appstrate.managed=true appstrate.run=<runId>`.
- **Process mode**: in a Firecracker guest the sidecar runs with `INTEGRATION_RUNTIME_ADAPTER=process` (`modules/firecracker/orchestrator.ts`) and the process adapter spawns integrations as guest subprocesses — same MCP wire, no container per runner. It spawns a `source.kind: "local"` runner only through a setuid `APPSTRATE_RUNNER_EXEC` wrapper onto a uid of its own from the `APPSTRATE_RUNNER_UIDS` pool, which only the Firecracker guest supervisor provides, and refuses the spawn without them (`docs/architecture/SIDECAR.md` → "A local integration runner is only as isolated as the thing that spawned it"). Tests run in this mode (they set the var explicitly, with a pass-through fixture wrapper).

  The app config's `localIntegrations` is false when no sandbox backend is configured (`SANDBOX_ADAPTER`); the integrations catalogue then marks local-source integrations « indisponible ici » in its Source column/filter (API · MCP distant · MCP local).

- **The sidecar, not the archive, decides executability**: for `server.type: "binary"` it marks the resolved `entry_point` executable (`0755`; it must be a regular file inside the bundle root, else the integration fails to boot) and no other file in the bundle. One `entry_point` is one file, so it must be built for the runner's CPU architecture and libc (musl in the docker runner).
- **MCPB-vocabulary `server.type` preserved**: `source.server.type` uses the MCPB vocabulary exactly (`node|python|binary|uv`). The integration manifest as a whole is AFPS-native, not strict-MCPB, so an `.afps` archive is not drop-in installable as a `.mcpb` extension in a strict-MCPB host.
- **Tools surfaced to the LLM**: the sidecar's `McpHost` multiplexes spawned tools under a namespaced prefix (`{namespace}__{tool}`). The platform's run loop registers one Pi tool per advertised tool and calls it through the sidecar's `/mcp` (`apps/api/src/services/run-loop/tool-sources/local-source.ts`). **The per-connection selector**: a run binds a SET of connections per integration (connection model, below), and a namespace holding more than ONE gets a REQUIRED `connection` property injected on each of its tools — `type: "string"`, `enum` = the labels of the connections serving that tool (a single label when only one does), description pairing every label with its `accountId` so an opaque label is still tellable apart (`withConnectionParam`, `mcp-host.ts`).

  Dispatch is keyed by `(tool name, connection label)` — per-tool, not per-namespace, since one namespace aggregates tools from several clients — and the host strips the selector before forwarding; an absent or unknown value comes back as a tool-level error listing the labels, never as a guessed connection. The N connections serving one upstream tool share ONE advertised descriptor: sibling routes are keyed by the upstream tool's original name, so the name the first connection registered is the one the others join.

  A namespace holding a SINGLE connection is advertised exactly as its upstream declared it, byte-identical to the one-connection model — the degenerate case, not a mode.

  No tool of a namespace holding several connections may declare a `connection` property of its own, even one a single connection serves, rather than have the upstream's parameter shadowed: the sidecar does not serve it (`McpHost.buildTools`), and the platform keeps the first connection's tools and fails the others (`dropConnectionParamConflicts`, `tool-sources/index.ts`) or, for a definition announced before the sandbox started, refuses that tool's calls (`connection_param_conflict`).

### An integration that cannot reach a run

**Two moments, one rule**: an integration can fail to reach a run when the launch resolves it, or when its server starts. Either way the run goes on without it and says so, unless the agent marks it `required`: the run then ends, with the same error.

**Platform side (run kickoff, `integration-spawn-resolver.ts`)**: `resolveIntegrationSpawns` returns `{ specs, dropped }`, and a declared integration that cannot be resolved is DROPPED — the run still starts, with the subset that resolved, unless the agent marks the dropped one `required`.

"Run with what you have" is a supported product mode (an integration the agent does not mark `required` binds 0..N connections, and the readiness verdict tells bound, unbound and blocked apart), so this must not throw, and it is never silent.

Every drop travels back to `run-context-builder.ts` → `run-pipeline.ts`, which turns each drop into one `warning` step of the run's transcript (`droppedIntegrationSteps`), coded `integration_dropped` (`INTEGRATION_DROPPED_EVENT`) — level `info` for an absence somebody chose (an `integration_unbound` cascade verdict, `no_tools_selected`), `warn` for every other reason — carrying `integration_id`, a machine-readable `reason`, the `unbound_code` of an unbound drop, an optional `detail` and, when the drop is about one bound connection, its `connection_label` — the drops of one bound set share `integration_id` and differ by label.

The run's loop stores these steps right after the message that launches the run, so its transcript opens on them, ahead of anything the agent does. Without it a run that started with a subset of its tools is indistinguishable from an agent that simply chose not to call them.

The `reason` vocabulary is exactly one value per drop site in `resolveOne` — `not_found`, `not_integration`, `invalid_manifest`, `not_active`, `remote_source_invalid`, `remote_url_unrenderable`, `remote_url_blocked`, `local_server_not_runnable`, `no_delivery`, `bound_set_incomplete`, `unbound`, `resolve_error` — and `no_delivery` is deliberately the one bucket that collapses several server-side causes (missing connection, decrypt failure, credential found dead by the refresh before the run, no delivery mapping), because from the operator's seat they all mean "no usable credential".

**A bound set is spawned whole or not at all**: when one member of a set of two or more connections yields no delivery, the integration is dropped entirely — the lost member marked `no_delivery`, every survivor `bound_set_incomplete` — because a lone survivor gets no `connection` selector and would silently take every call meant for the lost member.

The run's connection snapshot (`runs.resolved_connections`) tells three cases apart. No key: the cascade judged the integration inert (no selected tool or agent scope and no auth requiring a credential, and not `required`), so it is not bound and is skipped with no marker. `"<id>": []`: the cascade bound it to no connection — a non-required integration with nothing to bind, switched off in the space, or a layer explicitly set to `[]` — and it is dropped before any server or credential is resolved, as `not_active` when switched off and `unbound` otherwise. No key for an integration that does expose tools: the snapshot and the spawn disagree, a `resolve_error`.

**A dropped integration the agent marks `required` ends the run**, whatever the reason. It has no spawn spec, so no tool source that could fail: `runAgentInProcess` (`run-launcher/in-process.ts`) reads `plan.droppedIntegrations` and fails the run with the error of a required integration that did not start (`requiredFailure`: `Required integration '<id>' failed to start: <why>`), before a sandbox starts or the model is asked. Every run the platform hosts goes through there: launched by hand, by a schedule or by another run.

The refusals of the launch come first and create no run (the `409` of a missing connection or of an integration switched off, below). A selection made only of `api_call`/`api_upload` tools the space blocks is not a drop: the run goes on without them, degraded, `required` or not.

The agent of a run that goes on is told as well: every drop reaches its system prompt as an unavailable integration with its reason (`unavailableIntegrations`, `@appstrate/afps-runtime` `bundle/platform-prompt.ts`), so it does not claim results from it.

One case is NOT a drop: an unsatisfiable `source.server.version` pin raises `DEPENDENCY_UNRESOLVED` and fails the whole run with a structured 422 — a pinned run must never silently spawn without the integration.

**Sidecar side**: `bootIntegrations` (`sandbox/sidecar/integrations-boot.ts`) boots the run's local connections in two phases — it PREPARES them concurrently (credentials fetch, then the runner's spawn + connect; at most `INTEGRATION_BOOT_CONCURRENCY` at once), then REGISTERS them on the `McpHost` one at a time in spec order, because the host allocates namespaces and sibling tool names by arrival and a run's tool names must not depend on which connection answered first — so the boot costs its slowest wave, not the sum of every connection.

The sidecar serves where each integration stands at `GET /integrations?wait_ms=` (`@appstrate/core/sidecar-types`; control token, see `docs/architecture/SIDECAR.md` → "Authentication"). The platform's local tool source (`apps/api/src/services/run-loop/tool-sources/local-source.ts`) announces the integration's tools before the sandbox starts and reads the sidecar's report afterwards (asking again no sooner than 250 ms), keeping the real definitions only under the spec's namespace and within the exposure the platform applies.

A tool of an integration that failed to start, or did not start within the readiness deadline, answers that it is unavailable and why (`packages/runner-pi/src/tool-source.ts`); a REQUIRED integration's failure stops the run (`ToolSource.required`), and so does a required source whose sandbox stops answering mid-run. How a local source is announced, and when a run may succeed, is the next section.

## AFPS Integrations — announcing a local source before its sandbox starts

A system package's `source.server.tools` entries may carry `input_schema`, an Appstrate extension beyond the advisory catalog of AFPS §7.1. It is read for system packages only (`integration-spawn-resolver.ts`, through the same system-package predicate `runnerGrants` uses): a system package's manifest and server ship in one release, and `scripts/test/sandbox-mcp.test.ts` holds their definitions equal by fingerprint.

An organization's integration declares nothing this way, whatever its manifest says, because its server's definitions carry fields a manifest entry cannot (`title`, `annotations`, `outputSchema`, `execution`, `_meta`).

The build refuses a system integration whose entries declare `input_schema` on some tools but not all, or an `input_schema` that is not a JSON object (`findPartlyDeclaredToolSchemas`, `findInvalidLocalToolSchemas`). A catalog past `OBSERVED_TOOLS_MAX_COUNT` entries declares nothing.

When every entry declares one, the tools are announced to the model before the sandbox starts, so the first model request does not wait for it. A source's tools are announced from, in order: its stored listing, then the declaration (`getDeclaredLocalToolDefinitions`, carried on the spec as `declaredTools`), then the sandbox's own report, which the model waits for.

A source bounds its own start and a call waits for it, with no second deadline: `ToolSource.ready` rejects by itself when the start fails, runs past the source's bound (the sandbox readiness window for a local source, counted from the session's opening, which also ends a poll of the sidecar whose answer does not come; the connect deadline for a remote one) or the loop is aborted. A call to an announced tool while its source is still starting waits for `ready`, ending early only when the call itself is aborted; a source that did not start answers through its own error ("failed to start (…)").

Once the sandbox reports, each announced definition is compared by fingerprint (`toolDefinitionFingerprint` of the raw tool) with the real one: an identical definition changes nothing, a differing one goes through the drift verdict (refused as "changed since it was announced", or "definition_not_approved" while it awaits approval), and an announced tool the sandbox does not list is refused as not listed.

No tool of the loop runs before every required source is ready, the harness tools `publish_file` and `output` included: `toolSourceFactories` (`packages/runner-pi/src/tool-source.ts`) registers one Pi `tool_call` handler that waits for the required sources, whichever extension registered the tool, and blocks the call naming the required integration when one failed to start.

The model may think and ask for tools at once; a required source that fails to start fails the run before anything acted, and a loop with no required source registers no handler and waits for nothing. The run and the tools read one promise (`RunToolSources.required`).

A stop or the timeout wins over a success while the run waits for its required sources or sweeps its outputs (`deferredWorkspacePort` ends each wait on the operation's own signal); once the run's result is handed to the terminal write, the run ends as it finished.

A run whose loop ends in success, or on a question to the person, is declared `success` or `input_required` only once its required sources are ready (the sink's finalize in `run-launcher/in-process.ts` awaits `required`): a source that fails or does not start in time turns the result into the required-integration failure. A run that already failed, was cancelled or timed out does not wait, and an optional source is never waited for.

## AFPS Integrations MITM credential injection (`delivery.http`)

When an integration's `manifest.auths.{key}.delivery.http` declares a header (`in: "header"`, on `api_key`, `oauth2`, `basic` and `custom` — see AFPS §7.2) or a query parameter (`in: "query"`, on `api_key` and `custom`), the sidecar routes its upstream HTTPS calls through a MITM proxy hosted **inside the sidecar**, one per spawn spec (per bound connection, so two connections of one integration never share a listener or a credential cache).

The integration's MCP server never reads the credential — the proxy injects the configured header or query parameter on the way out, refreshes the underlying OAuth2 token transparently when it nears expiry, and recovers from a mid-run `401` by force-refreshing and retrying once.

```
sidecar
  ├─ planCaBundle() + createOpensslCertGenerator()   ← per-run CA, openssl-backed
  ├─ createCertMinter({ caCert, caKey })             ← lazy per-SNI leaf certs
  ├─ for each SPAWN SPEC (one per bound connection) with httpDelivery:
  │     ├─ GET /internal/integration-credentials/<id>?connection_id=<uuid>  ← initial payload
  │     ├─ createIntegrationCredentialsSource()                  ← cache + refresh hook
  │     ├─ createIntegrationMitmListener() (binds 0.0.0.0 in Docker mode) ← one inner Bun.serve per upstream authority (host:port), each on a unix socket (0700 dir)
  │     └─ docker create … --network appstrate-exec-<runId>     ← per-run bridge, DNS alias `sidecar`
  │             -e HTTPS_PROXY=http://sidecar:<port>
  │             -e NODE_EXTRA_CA_CERTS=/tmp/appstrate-ca.pem
  │             -e SSL_CERT_FILE / REQUESTS_CA_BUNDLE / CURL_CA_BUNDLE
  │        docker cp <ca.pem> <id>:/tmp/appstrate-ca.pem
  │
  └─ on upstream 401:
        listener.refreshOnUnauthorized(authKey)
          → POST /internal/integration-credentials/<id>/refresh?connection_id=<uuid>
          → swap in-cache payload, retry the upstream call once
```

Platform surface:

- `GET /internal/integration-credentials/{scope}/{name}?connection_id=<uuid>` — for each auth, the upstreams it covers and its live `HttpDeliveryPlan`, whose `value` is the only secret in the answer: no stored credential field, no refresh token, no expiry.

  The sidecar asks again when an upstream rejects what it injected. OAuth2 tokens refresh proactively when within `OAUTH_REFRESH_LEAD_MS` of expiry. Auth: same Bearer run-token as `/integration-bundle`.

  Same dep-and-activation guard (the running agent DECLARES the integration and the space has it ACTIVE) so a leaked token can't enumerate credentials across the org.

  `connection_id` is REQUIRED on both routes and must be one the run's `resolved_connections` snapshot bound for that integration — `400` otherwise, naming the bound ids. There is no "the run's connection" left to default to, and a run token therefore cannot reach a connection its own kickoff did not bind.

- `POST /internal/integration-credentials/{scope}/{name}/refresh?connection_id=<uuid>` — force-refresh the named connection's credential, never another connection of the integration.

  `410` `integration_connection_needs_reconnection` when it cannot be recovered — a connection already flagged `needsReconnection`, a revoked refresh token, an OAuth2 connection holding no refresh token, or refresh failures escalated past the threshold — with the connection flagged `needsReconnection` and the failure stamped on the run; the sidecar stops retrying and the integration receives the upstream `401` unchanged. `502` when the credential is not refreshed now but stays usable.

  Both carry the RFC 9457 extension member `cause`, worded once in `apps/api/src/lib/credential-failure.ts`; the sidecar reads only the status.

  An auth nothing can refresh (not OAuth2, or OAuth2 with no refresh client) is counted instead, since one `401` can be a transient upstream fault: `502` while fewer than `INTEGRATION_REFRESH_MAX_FAILURES` consecutive rejections are counted, then `410`, flagged, like the above.

  The count is a streak, not a window: a successful (2xx) call through the credential ends it (`clearUpstreamRejections`, a non-OAuth2 connection only — an OAuth2 count tracks refreshes), so a dead key is flagged on its Nth rejected run however far apart the runs are, and a working key that sometimes gets a 401 is not.

  Two counts have no success to end them and accumulate until a reconnect: an OAuth2 connection whose refresh cannot run (no resolvable client, no token endpoint), and a local MCP server that reports a rejected credential through the `dev.appstrate/credential: rejected` tool-result meta (e.g. `@appstrate/ssh` — its successes cross no proxy). "Consecutive" is approximate besides: the sidecar's success report is best-effort, one fire-and-forget call per streak it knows of.

  The platform credential proxy (`/api/credential-proxy/proxy`) counts its unrefreshable 401s through the same `recordUnrefreshableRejection`, relaying the upstream `401` unchanged, and ends the streak on a 2xx itself.

  `/refresh` takes `credential_revision`, the revision of the rejected credential (from the payload): when the connection no longer holds it, the forced refresh is a plain read — `200` with the current credential, nothing refreshed or counted. Without it (a local MCP server with no credentials source), the rejection counts against the current credential.

- The platform records what a run observed of an integration's tools itself (`recordRunObservedTools`, `apps/api/src/services/run-observed-tools.ts`): the remote and platform sources from their own listing, a local one from its sandbox's report.

  The selected tools the run could not expose are recorded on the run; the listing becomes the integration's tool snapshot only for a platform-origin run (`run_origin = 'platform'`: a remote-origin run executes on the caller's machine and is no authority on organization state) and never for an integration bound to the runtime. A run no longer in flight records nothing, and a failure is logged without failing the run.

- `POST /internal/integration-calls` — `204`; a batch (1 to 100 records, each with its `call_id` and `called_at`) of the upstream calls the run's sidecar dispatched, journaled in `connection_calls` (see **Call journal** below).

  Same run token as the GET, but every record is checked against the run's frozen snapshot alone, never the live agent nor the space's activation: a non-null `connection_id` must be one the run bound to that integration (`resolved_connections`, else `400 connection_not_in_run`), a null one must name an integration the run resolved (`resolved_integration_versions`, else `400 invalid_request`); one record that fails refuses the whole batch (as does a body out of bounds, `400`) and nothing is written.

  A record carrying `credential_revision` (a 2xx answered with that credential) ends the named connection's rejection streak, on that credential only: the reset is one UPDATE scoped to the run actor's reach (own or shared, same space and integration) and to that revision, so nothing is reset with no actor, lost reach, a replaced credential, or a connection already flagged `needsReconnection`.

  A record carrying `required_scopes` (a `403` through a connection whose `WWW-Authenticate` is `insufficient_scope` naming scopes; refused `400` on any other record) is the connection's step-up demand: `recordRequestedScopes` writes it on the connection (`requested_scopes`, minus what it holds) when it is an OAuth2 connection (one with a minting client: a consent is what grants scopes, and only its grant clears them) that the run's actor reaches, and the run's `metadata.scope_requests[]` is stamped with the connection's whole standing demand, one entry per connection. The owner gets a `connection_scopes_requested` notification, one unread notice per connection.

  A connect run's token has no run row and gets `404`.

  The GET and `/refresh` payloads carry `credential_revision` (a short sha256 of the stored ciphertext: every credential write changes it, and so does a re-key, which only makes one verdict miss) and, while a non-OAuth2 connection has one, `rejection_streak` (on the GET, and on a `/refresh` `200` that answers a superseded revision with the current credential; a non-OAuth2 forced refresh otherwise answers `502`/`410`, and an OAuth2 connection has no streak). The sidecar sets `credential_revision` on the first 2xx after a streak it knows of (announced at boot, or counted by a `/refresh` `502` in this run), and sends that record at once rather than at the next flush.

### Refreshing a credential

Refresh decision: `refreshConnectionCredential` (`apps/api/src/services/integration-token-refresh.ts`) is the one decision over a connection's credential, shared by the sidecar endpoints, the credential proxy, the run launch and the background sweep. Each caller names a trigger — `expiring` (a read) or `rejected` with the `credential_revision` upstream rejected — and translates the outcome: `refreshed`, `kept`, `retry` or `dead`.

A rejection names its credential, so one the connection no longer holds is treated as a read and counts nothing; a read refreshes only inside `OAUTH_REFRESH_LEAD_MS`.

The exchange is `performRefreshTokenExchange` (`@appstrate/connect`), serialized per connection by `dedupedRefresh` (`apps/api/src/lib/deduped-refresh.ts`: in-process singleflight, Redis lock, re-read under the lock). The re-read sees `needsReconnection`: a flagged connection's write-back could not land, so a rejection answers `dead` and a read keeps the stored token, neither spending the refresh token.

`invalid_grant` or no stored refresh token flags the connection and answers `dead`. A refused client (`invalid_client`, `unauthorized_client`) answers `retry` with cause `oauth_client_rejected`, a refused request (`invalid_scope`, `unsupported_grant_type`, RFC 6749 §5.2 codes; `invalid_target`, RFC 8707) `retry` with cause `oauth_request_misconfigured`: each is a client or manifest defect no reconnect can fix, is never counted and never flags the connection (`TokenErrorKind` `client_rejected` / `misconfigured`, `@appstrate/connect`).

A client whose credentials were saved for another authorization server (_Registered client binding_ below) is a refused client too: the request is not sent, and the refusal is logged but not recorded on the client row, having no RFC 6749 `error`. The integration path records a token endpoint's own refusal on the OAuth client row (`last_refresh_error`, `last_refresh_error_at`, exposed to administrators on the client DTO and cleared by the next refresh through that client that succeeds); the sweep logs it once per OAuth client per pass (`credential_refresh_oauth_client_refused`).

Any other IdP failure (network, 5xx, 429, non-JSON body, unknown error code) is counted, and answers `dead` once it escalates the streak (`INTEGRATION_REFRESH_MAX_FAILURES`, token expired past `INTEGRATION_REFRESH_GRACE_SECONDS`), `retry` otherwise. A write-back that misses because the row was flagged meanwhile is `dead`; reconnected meanwhile, `retry`. An error that is no verdict on the connection (a database fault, an incoherent client auth) is thrown, never answered as an upstream failure: a `500` on the sidecar endpoints, the upstream `401` relayed and the error logged on the proxy.

On the proxy, `refreshed` replays the call with the new credential and `kept` with the one the connection now holds; `retry` and `dead` relay the upstream `401` (body unchanged) annotated with `X-Appstrate-Credential-Status: in_use; cause=…[; failures=…; max-failures=…]` or `needs_reconnection; cause=…` — the public projection of `retry` / `dead`, whose internal names never leave the platform (produced once by `forceRefreshIntegrationProxyCredentials`, formatted and parsed in `apps/api/src/lib/credential-status-header.ts`; the route strips an upstream's own copy), which the MCP `call_integration_tool` reports, for a `{ns}__api_call` tool, as the entry's `credential` member `{ status, cause, detail, failures?, max_failures? }` — so a caller tells a credential the platform could not recover from a request the upstream refuses with a good one.

On a streaming upload (body not replayable) the route sets `X-Auth-Refreshed: true` only when the forced refresh served a credential (`refreshed` / `kept`); on `retry` / `dead` it relays the verdict alone.

Where the decision runs. Four paths reach `refreshConnectionCredential`, and none of them exchanges a token that is still valid:

- **On demand.** A run's credential read refreshes an expiring token (`expiring`), and a rejected upstream call forces a refresh (`rejected`), as above.
- **Credential proxy pre-check.** `/api/credential-proxy/proxy` (`services/credential-proxy/integration-resolver.ts`) refreshes a token inside `OAUTH_REFRESH_LEAD_MS` of expiry before sending, so the first call outside a run after an expiry is not a `401` and a replay. The OAuth client of any refresh is scoped from the connection (`org_id`, nullable `space_id`), never from the caller's space.
- **Run launch.** A runner keeps for the whole run what `delivery.env` and `delivery.files` hold at its start, so `fieldsForDelivery` (`services/integration-spawn-resolver.ts`) refreshes a token inside `OAUTH_REFRESH_LEAD_MS` of expiry before rendering them; an auth delivered over http is left to the on-demand path. The launch request waits at most 10 s: past that, on `retry` or on a thrown error, the stored token is delivered and the platform logs a warning (the refresh itself goes on and is stored). `dead` drops the connection as `no_delivery`, its `detail` naming the cause.
- **Background sweep.** `services/credential-refresh-sweep.ts` runs unconditionally, with no environment switch: an hourly scan (`43 * * * *` UTC) over OAuth2 `integration_connections` (client set, not `needs_reconnection`) and the OAuth `model_provider_credentials`; the scan job refreshes the rows it claimed itself, one scan queue (`credential-refresh-scan`) and no second one. It exists to keep the refresh token of an idle credential alive against a provider that expires unused ones; access-token freshness stays on demand.

  A row is due when its token expires within `OAUTH_REFRESH_LEAD_MS` (or has expired) and `refresh_checked_at` is NULL or older than the 23 h visit interval (one cron period short of a day, so scan-start jitter never defers a visit an hour); one `now` serves the predicate and the stamp.

  The claim is one atomic `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)`, at most 500 rows per source per scan, and it decrypts nothing. It stamps `refresh_checked_at` BEFORE the attempt, success or failure, and every credential write stamps it too: a credential refreshed on demand is not visited again within the interval, and a failing row is retried once a day. A failed refresh is not retried within the scan, the claim having spent the visit.

  The manifest read is the one a connect reads (`readIntegrationManifestForConnect`): the `latest` published version, and the draft while none is published, so a connection made on a draft is kept alive too. Without Redis the scan runs in-process. A model credential's refresh goes through the proactive token resolver; the claim filters on the `model_provider_credentials.needs_reconnection` column.

`needs_reconnection` is the stop state: a credential reaches it by one of `CREDENTIAL_DEATH_CAUSES` (`@appstrate/core/sidecar-types`): `refresh_token_revoked` (`invalid_grant`), `refresh_token_missing`, `refresh_failures_exhausted` (`INTEGRATION_REFRESH_MAX_FAILURES` consecutive failures on a token expired past `INTEGRATION_REFRESH_GRACE_SECONDS`; values and rationale: `docs/ENV.md`), `unrefreshable` or `credentials_undecryptable`. The sweep skips a flagged row and the claim never selects one.

Whichever path flips the flag, the false → true transition emits once the module event `onCredentialNeedsReconnection` (`@appstrate/core/module`; `kind` is `integration_connection` or `model_provider_credential`), the webhook event `credential.needs_reconnection`, and, for an integration connection only, a `credential_needs_reconnection` notification to its owner (a model credential has no owner notification yet).

The row keeps the death: `needs_reconnection_cause` (one of the causes above) and `needs_reconnection_at` are written in the same UPDATE as the flag, nulled by every clear (a reconnect, a rotated key), and exposed on the connection and model-credential DTOs; the boolean is the authority on whether it is dead. The flip is audited as `integration.connection.needs_reconnection` / `model_provider_credential.needs_reconnection` (actor `system`, `after: { cause }`). For a model credential the column is the only authority: the encrypted blob carries no death flag.

### Network and egress

Key invariants:

- **Network model**: each run gets its own user-defined bridge network `appstrate-exec-<runId>` (created by the platform launcher, sidecar attached with alias `sidecar`). Runner containers join the same network and reach the MITM listener via Docker's embedded DNS (`http://sidecar:<port>`). `--network container:<id>` is not an option: `docker start` races the daemon's short-id lookup on Docker Desktop and leaves the runner stuck in `Created`. Process mode inherits the parent's NS — `127.0.0.1:<port>` reaches the listener directly.
- **A runner's network beyond its connection's URIs is a platform grant**: `runnerGrants` (`apps/api/src/services/runner-grants.ts`) grants a system package the network its manifest asks for (`_meta["dev.appstrate/runner"].network`, `@appstrate/sandbox`'s), and the spawn resolver maps it through `SANDBOX_EGRESS`: `network: "proxy"` under `open`, an empty `egress` policy (deny-all) under `closed`; an organization package never gets one. What each value mounts in the sidecar: `SIDECAR.md` → "Transparent egress".
- **Egress is a per-connection allowlist**: a local runner reaches only what its connection's `authorized_uris` grant, **rendered** for that connection. The platform sets `IntegrationSpawnSpec.egress = { authorizedUris, declaredUris, allowAllUris }` for every local runner whose resolved auth declares `authorized_uris` or `allow_all_uris`, whatever its delivery: the MITM listener for `delivery.http`, otherwise the CONNECT listener + transparent plane (`mtls` included), and `connect.tool` login runners too. No `egress` means no egress route at all.

  A pattern may reference connection fields as `{$credential.<field>}` (e.g. `ssh://{$credential.host}:{$credential.port}`), rendered by `renderAuthorizedUris` (`@appstrate/afps-shared/authorized-uris`). Import validation (`packages/core/src/integration.ts`) allows two forms: placeholders in the host and port of a `scheme://` entry, or the **URL form** — exactly one `{$credential.<field>}` at index 0, then nothing or a placeholder-free suffix starting with `/` (`{$credential.site_url}/**`, `{$credential.webhook_url}`). Every referenced field must be declared AND `required` in `credentials.schema`; credential templates are forbidden on an `oauth2` auth and on an auth that declares `connect`, and allowed on one exposing `api_call`.

  A pattern may also reference a connection variable as `{$variable.<name>}` — on an `oauth2` or `connect` auth too, provided the entry shares the origin of the URL template that chooses the upstream its credential is for (a templated `source.remote.url`, else a templated oauth2 `issuer`) — rendered under the rules of "connection variables" below.

  At render time a host/port value outside `[A-Za-z0-9.-]` (so no `*`, `/`, `:`, `@`, whitespace), a value made only of dots, or a missing field DROPS the pattern; a URL-form value renders only when it is an absolute `http(s)` URL without userinfo, `#`, an empty `?` or `*`, and without a query unless the entry is the bare placeholder — an exact match the query cannot widen (origin + path + query; before a suffix, one trailing `/` is dropped), otherwise the entry is dropped. A connection whose submitted value would drop an entry is refused at connect time (`FieldsStrategy`, 400 `validation_failed` naming the field). An empty result denies everything.

  Invariant: every `api_call` path (sidecar, local resolver, platform proxy) matches the target against the RENDERED list, while the SSRF-exempt pins (a literal host for an `api_call`, a literal non-loopback host and port for a runner's listeners — `egress.declaredUris` carries the declared list to the sidecar) and cookie sharing come from the DECLARED literal hosts only — a user-supplied value never becomes a pin. A manifest cannot protect against its own author; rendering from the connection is what bounds the target to what the USER entered.

  A `uv` runner resolves its dependencies from the package index at startup through this same egress, so the index must be in `authorized_uris` or the bundle must vendor them. The TCP-level port rule (no explicit port = the scheme's default only), per-listener enforcement (incl. the SNI binding inside CONNECT tunnels), peer checks (by source IP in docker mode, by socket-owner uid in a Firecracker guest), and what the blind paths do not bound (CDN tenants behind a front, runner-to-runner traffic): `docs/architecture/SIDECAR.md` → "Runner egress allowlist".

- **Refresh storm protection**: per-`authKey` 5 s cooldown + in-flight dedup on `refreshOnUnauthorized` so a mis-scoped 401 (the credential is fine, the request itself is wrong) can't hammer the platform endpoint.
- **CA hygiene**: the CA is minted per run (one day of validity, openssl's smallest unit) and signs the per-host leaves. Its certificate is written to the sidecar's file system (`0444`) for `docker cp` and removed on `bootIntegrations().shutdown()`. Its private key stays in the sidecar: openssl reads it from disk, so the minter stages it (`0600`, in a `0700` directory) at the first leaf and removes it on `dispose` (`integration-cert-minter.ts`).
- **CA bring-up failure**: if openssl is missing or the run CA cannot be created, every `delivery.http` integration fails to start with that cause, before its credentials are fetched; it never starts without the injection. `delivery.env` integrations, whose credentials are set at container create time, still start.
- **`auths.{key}.delivery.http.allow_server_override`** (snake_case per AFPS §7.6): defaults to `false`. When the integration sets its own header or query parameter of the same name as the injection target, the proxy replaces it before forwarding (defence against integration code accidentally pre-empting the injection). Header names are compared case-insensitively, parameter names decoded and case-sensitively.
- **`delivery.http.in: "query"`**: the credential is never part of a logical URL. The parameter is written on the request as it leaves (`withQueryParameter`), after the allowlist and host-bound checks, which judge the URL as the caller wrote it, on the first attempt and on the replay after a refresh alike. An exact `authorized_uris` entry (`https://api.example.com/v1/items`) therefore matches a call that leaves the parameter out, and a parameter the caller wrote under that name is in the URL matched, then replaced on the request. The other parameters keep their bytes and order. `api_call` and remote MCP follow the same rule through `guardedFetchChain`, which writes the parameter on a hop only while credentials are forwarded. The rest is as for a header credential: a plain `http://` entry is refused at manifest write unless its host is in `EGRESS_ALLOW_INTERNAL_HOSTS` (`findCleartextInjectedCredentials`), and a `401` leads to the refresh or the reconnection.

  An upstream often repeats its query string: in every response header (`Location`, `Link`, `WWW-Authenticate`, a vendor's own), a `name=value` pair repeating the credential reads `name=REDACTED`, percent-encoded forms included, in any letter case. A caller that follows such a URL sends the placeholder back: it is replaced by the credential, `allow_server_override` or not. A redirect that repeats the pair is judged, and followed, with the placeholder too: a glob entry of `authorized_uris` matches it, an exact one does not, and the redirect is then handed back unfollowed. A header holding the value without its name (alone, or in a JSON `{"key":"…"}`) is relayed as the upstream wrote it, and so is the body, as for a `{{field}}` in the URL. No error, log line, event or journal row carries the value.

- **Invalid upstream status**: an answer whose status is outside 200-599 (`999`) reaches the integration as a 502 with its headers and body (`relayableStatus`); the call journal and the `request-forwarded` event keep the status the upstream sent.

- **`delivery.http.encoding: "base64"`** (AFPS §7.6, opt-in): applied AFTER the `{$credential.*}` template expands but BEFORE `prefix` is prepended — the recipe for HTTP Basic auth (`{ prefix: "Basic ", value: "user:{$credential.api_key}", encoding: "base64" }` → `Authorization: Basic <b64('user:'+key)>`). Git smart-HTTP on GitHub needs it too, since it rejects `Authorization: Bearer`: `value: "x-access-token:{$credential.access_token}"`. `delivery.http` is mutually exclusive with `delivery.env` per auth, each auth having its own delivery block.
- **Trust-store env block** (`buildProxyEnvBlock` + `buildCaEnvBlock` in `sandbox/sidecar/integration-runtime-adapter.ts`): the proxy vars pointing at the listener, and the per-run CA path in `NODE_EXTRA_CA_CERTS` (Node/Bun fetch), `SSL_CERT_FILE` (OpenSSL/libcurl), `REQUESTS_CA_BUNDLE` (Python requests/httpx), `CURL_CA_BUNDLE` (curl CLI) and `GIT_SSL_CAINFO` (git reads only its own variable, so it is load-bearing for `@appstrate/github-git`).
- **Operator observability** (`MitmListenerEvent`, `integration-mitm-listener.ts`):

  - `request-forwarded` carries `{ method, url, status, authKey, retried, credentialInjected }` (URL query string stripped — no `code=`/`token=` leak; header values are NEVER logged; `credentialInjected: true` with a 401 means the upstream rejected the credential);
  - `request-refused` carries `{ url, reason }` when the URL is off the connection's allowlist (`not-authorized`) or when the credential it would inject belongs to an auth whose `authorized_uris` leave the host to the caller (`credential not host-bounded`, the `credentialUrlPolicy` rule of `api_call`) or reach the target only through a wildcard past the registrable domain written under it (`credential target beyond its wildcard's registrable domain`) — the request is answered 403 and never forwarded;
  - `upstream-error` fires when the fetch threw before any response (TLS/DNS).

  `request-forwarded` only emits once a response landed.

- **Scope of the host-bound rule**: it is checked on every request that would carry an injected credential, the replay after a refresh or a `connect.tool` re-login included, and it bounds WHICH HOSTS receive the credential. It does not stop an allowlisted host from reflecting a value it received back in its response, so an `authorized_uris` list should name only hosts trusted with the credential.
- **Login placeholders are the login tool's own**: while a `connect.tool` login runs, the runner's MITM listener substitutes `{{key}}` with the login secret in every request the runner sends to the auth's authorized URIs, and it cannot tell the login tool's requests from a parallel tool call's. The sidecar therefore refuses any agent tool call to that runner whose arguments name a `{{key}}` of the connection's login inputs (`refuseLoginPlaceholders`, `sandbox/sidecar/integrations-boot.ts`), at any time in the run, so a call already in flight when a re-login starts is covered. The login tool itself is called with no arguments. Every string of the arguments is read, property names included, with the proxy's own placeholder grammar.

  Not covered: a tool that builds the placeholder from arguments that do not contain it (concatenation, decoding). The refusal is by name: on such a connection, an argument that legitimately contains `{{email}}` (a mail-merge template) is refused when `email` is one of its login inputs.

- **`process.env` inheritance gotcha**: integration code that shells out (e.g. `Bun.spawn`, `child_process.spawn`) MUST spread `process.env` into the child's `env` rather than passing a fresh object — `Bun.spawn({ env: {...} })` REPLACES the env, it does not merge. Dropping the proxy + CA vars silently bypasses the MITM listener and the request fails, on both backends:

  in docker it fails with `Could not resolve host` (the per-run network is `internal: true`, so direct egress is blocked); in a Firecracker guest the runner uids have loopback-only egress and their DNS is redirected to `127.0.0.1:53`, where the transparent plane, once the run's first plain-CONNECT runner has started it, answers with `127.0.0.1` and then refuses a MITM-delivery runner's connections; with no plain-CONNECT runner there is no plane, and the lookup fails against an unbound port. The plane serves only a runner whose egress is the plain CONNECT kind, so a proxy-unaware client there still gets out, bounded by that runner's allowlist. Reference: the `runGit` helper of `@appstrate/github-git` (`env: { ...process.env, ...local }`).

### `delivery.files` and the SSH integration

**`delivery.files` has three consumers**: `mtls` (client cert + key), `@appstrate/ssh` (an OpenSSH private key at `/run/secrets/ssh_key`, mode `0600`) and `@appstrate/sql` (the database password and its certificate authority, both `0600`). All are read by a process running as uid 1001 in the runner image, which is why the docker adapter streams the staged tree through `docker cp -` as a USTAR archive re-owned to that uid — `docker cp <hostdir>` stamps the sidecar's uid and an owner-only mode then locks the runner out of its own credential.

The SSH server (`scripts/system-packages/integration-ssh-*/server/index.ts` (the highest-versioned directory)) is the second first-party server that shells out — to the `ssh`/`sftp` clients the bun runner image bakes in next to `git` — and it reaches a proxied target through an OpenSSH `ProxyCommand` (`server/proxy-connect.ts`) that speaks HTTP CONNECT to the sidecar's egress listener, since OpenSSH has no CONNECT support of its own.

The server is hand-rolled JSON-RPC over stdin, read continuously, with one call at a time; it sends progress every 15 s to a caller that asks, and a cancelled `ssh_exec` (client timeout or abort) is stopped on the target as a timed-out one is. Calls of one server process less than 300 s apart share one authenticated connection (an SSH ControlMaster in the process's 0700 session directory, closed when the server ends), so a target rate-limiting new connections (`ufw limit`, fail2ban) does not ban the run's egress.

An `ssh_exec` past its `timeout_seconds` is stopped on the target: its process group — or its pid alone when a wrapper leads the group — gets SIGTERM, then SIGKILL. `~` and `~/…` in an SFTP path start at the account's home directory; `~user` is refused. The listener tunnels only to the connection's own target: the manifest's `authorized_uris` is `ssh://{$credential.host}:{$credential.port}`, so `port` is required and `host` is a DNS name or IPv4 literal (the per-run bridge is IPv4-only).

**The connection's Unix account is the boundary**: `ssh_exec` hands its string to that account's login shell — SSH `exec` has no argv at the protocol level, so there is no narrower payload — and what the account may do is the whole of what an agent may do through the connection. Narrowing it (a dedicated user, sudoers, a restricted shell) is the operator's act on their own machine; the install block only authorises the key, with `restrict` and no `command=`. "Read-only" is per AGENT, not per connection: the platform's `toolAllowlist` withholds the writing tools — `ssh_exec`, `ssh_write_file`, `ssh_edit_file` — from an agent that must not change the target, so one connection serves a reader and a writer at once.

Host keys are pinned (`StrictHostKeyChecking=yes` against a per-process `known_hosts` rendered from the connection's `host_key`); there is no trust-on-first-use, because nobody is present in an autonomous run to accept a key on first contact. The platform does not fetch that key — the user reads it off the target and supplies it on the connect form, from a session they authenticated themselves, which a remote scan by definition is not. The fingerprint the install block prints is read on the target too, so comparing it with the pinned one only confirms the user pinned this server's key; what guards a run against interception is `StrictHostKeyChecking` against that key.

The key pair itself is minted by the platform: `services/connect/provisioning.ts` holds a code table keyed by package id and auth key (`@appstrate/ssh` / `primary`), and `readProvisioning` answers only for a package the platform loaded as a system package, so an org row carrying that id is never provisioned; no manifest declaration is read. The connect form also refuses a host the RUNNER could not reach (`isBlockedHost` on a literal: the host is rendered from the connection, never a literal of the manifest, so `EGRESS_ALLOW_INTERNAL_HOSTS` cannot exempt it on the runner's floor), so a connection is not created against an address every run would then fail on.

- **`delivery.files` under the process adapter**: the sidecar and every runner share one filesystem on different uids, so a file is written with the owner bits of its declared mode and no other (`0644` lands as `0600`), and the exec wrapper gives it to the runner's uid before dropping (`--own`, `apps/api/src/modules/firecracker/guest/runner-exec.c`): the runner reads it, the sibling runners do not. The wrapper follows no symlink on the way, so a declared path must cross none; and a file given away is no longer the sidecar's to remove from a sticky directory it does not own (a path directly under `/tmp`), where it stays until the guest ends.

  A declared path holds one connection's file per run. A runner whose spec declares a `delivery.files` path another connection of the run already holds is refused at spawn — it would read that connection's credential (`integration-runtime-adapter-process.ts`); an integration hardcoding its file path (the SSH integration's `/run/secrets/ssh_key`, the SQL integration's `/run/secrets/sql_password`) therefore binds several connections only under the docker adapter.

  The sidecar is not root: in the guest it can write `/run/secrets/`, which the supervisor gives it (0711, `SIDECAR_DIRS`), and `/tmp`. A runner whose declared path it cannot write (`/etc/<vendor>/…`) is refused at spawn, naming the path.

  The docker adapter needs none of this: each runner is its own container, and its files are copied into that container's filesystem at the declared path (`stageFileMountsOnHost`, `integration-runtime-adapter-docker.ts`).

- **`@appstrate/sql` reaches its database through the same egress listener**: its server opens the `CONNECT` tunnel itself (`proxy-connect.ts`, the copy it shares with `@appstrate/ssh`) and hands the socket to node-postgres, bundled in the package by `scripts/vendor-pg.ts` since a system package ships no `node_modules`. It never dials past the listener, and TLS runs end to end inside the tunnel.

- **Operator prerequisite for `@appstrate/ssh`: OpenSSH ≥ 7.2 on the target.** The installed key line starts with `restrict`, which an older sshd rejects, so the install block refuses an older sshd before writing anything.

### Transparent egress for `delivery.env` runners

Many MCP servers ship an HTTP client that ignores the proxy variables. In
docker mode, and in a Firecracker guest, the sidecar therefore answers a
`delivery.env` runner's DNS lookups with its own address and splices the raw TLS
or HTTP connection on to the real host, under the same allowlist and SSRF floor
as the `CONNECT` path. No CA is involved, so certificate pinning keeps working.
`delivery.http` runners are excluded, since splicing would bypass the
credential injection. How it works: [`SIDECAR.md`](./SIDECAR.md), "Transparent
egress".

## AFPS Integrations — scope model & tool selection (niveau 2)

Integration manifests model OAuth scopes via AFPS's snake_case vocabulary, exposing discrete MCP tools the agent can pick from. The manifest declares the catalog under `auths.{key}.scope_catalog` (§7.4); agents declare which tools they consume; what one agent needs on an auth is the union of the `required_scopes` of the tools it selects plus the `scopes` it names (`requiredScopesForAgent`, `@appstrate/core/integration`).

### Manifest fields

Two additive manifest fields (validated by `packages/core/src/integration.ts`, per AFPS §7.4 + §7.8):

- `auths.{key}.scope_catalog: Array<{ value, label, description? }>` — catalog of OAuth scopes the upstream IdP exposes for this auth. Optional. When declared, `auths.{key}.required_scopes` and `tools_policy.{name}.required_scopes` are validated as a subset; the IdP remains the ultimate authority at consent time.
- `tools_policy.{name}: { required_scopes? }` — per-MCP-tool policy table (AFPS §7.8). For a `local` source it is a sparse overlay on the integration's own `source.server.tools`; for a `remote` source that declares one, its keys are also the tools an agent can select by name (`resolveIntegrationToolCatalog`). `required_scopes` is a **per-auth map** `{ <auth_key>: string[] }`: it binds the scopes a tool needs to one or more declared `auths` entries and drives the agent-install scope union for OAuth consent. Each key MUST be a declared auth and its scopes ⊆ that auth's `scope_catalog`.

  Keying by auth is consent inference only — NOT an exclusivity lock: an auth absent from the map (e.g. a `pat` alongside a scoped `oauth`) still serves the tool, and the run/schedule connection picker uses `connectableAuthKeysForAgent`, which offers every declared auth. `hidden_tools: string[]` (§7.8) additionally suppresses tools from `tools/list` regardless of agent selection.

### What the agent declares

Agent-side, the integration **version** is a bare semver string on `dependencies.integrations.<id>` (§4.1, flat like skills); the per-integration **configuration** (tool/scope/auth selection) lives in the separate top-level `integrations_configuration.<id>` map (§4.4):

```jsonc
{
  "dependencies": {
    "integrations": {
      "@appstrate/github-mcp": "^1.0.0",
    },
  },
  "integrations_configuration": {
    "@appstrate/github-mcp": {
      "tools": ["list_issues", "issue_write"],
      "scopes": ["user:email"],
      "required": true,
    },
  },
}
```

A dependency with no configuration leaves no `integrations_configuration` entry — all three dependency maps are flat `{name: semver-range}`.

The config's `tools[]` drives the allowlist the platform exposes the run's tools by (`exposeSpecTools`, `tool-sources/exposure.ts`) + OAuth scope inference; `scopes[]` is the escape hatch; `auth_key` (§4.4) disambiguates a multi-auth integration; `required` (§4.4, boolean, default `false`) makes it mandatory for a run — see the connection model below. It is the agent's, not the integration's.

The integration manifest's connection requirement `required` (`_meta["dev.appstrate/connection"].requirement`, or `_meta["dev.appstrate/auth"].required: true` on any of its auths; `manifestHasRequiredAuth`, `@appstrate/core/integration`) is a different fact: it says the integration cannot operate without a connection, so the resolver judges it even when the agent selected no tool or scope instead of skipping it as inert — it says nothing about whether this agent needs it. The agent's `required` disables that inert skip as well.

Every `integrations_configuration` key MUST match a declared `dependencies.integrations` entry — the dep map is the canonical "is this integration declared" gate, and an orphan config key is rejected at manifest validation. `parseManifestIntegrations(manifest)` merges both into `{ id, version, tools?, scopes?, auth_key?, required? }[]`; `writeManifestIntegrations` splits them back, merging each configuration onto the stored one so a key it does not model (`_meta`, an extension) survives an editor save. These two functions in `@appstrate/core/dependencies` are the single read/write path.

### Default tools

**Least-privilege selection**: `tools` and `tools: []` are NOT equivalent. An absent `tools` inherits the integration's declared `default_tools` (Appstrate extension, being standardised: afps-spec#39; `resolveEffectiveToolSelection` in `@appstrate/core/integration`). Every shipped system integration with a callable surface declares one — `["api_call"]` for an API-only integration (`source.kind: "none"`), an explicit list of tool names for one backed by an MCP server — so adding the dependency alone already yields a callable surface. An explicit `[]` overrides the default and selects nothing. The agent author narrows or widens the selection per tool via the editor UI's checkboxes, "Select all", or the §4.4 wildcard.

**`default_tools` is per package and chosen by the integration author; the platform supplies no fallback.** An integration that declares none has no default: an agent depending on it selects its tools explicitly, or exposes nothing (see "Zero callable tools" below). An absent `default_tools` is never read as "every declared tool", for three reasons:

- what an omission grants is the integration author's decision, never one the platform takes on an author's behalf;
- for a remote integration that declares no `tools_policy`, "every declared tool" is a wildcard in all but name, granted without `allow_undeclared_tools`;
- it would redefine what an absent `default_tools` means for every third-party integration.

**A default is what an agent gets without choosing, not a least-privilege selection.** The default of a shipped integration backed by an MCP server is its exposed surface, write tools included (`ssh_exec` on `@appstrate/ssh`, `push` on `@appstrate/github-git`): each list names, never as `"*"`, every tool the integration exposes that is not hidden.

A new connection with no scopes requests the auth's `required_scopes` plus the scopes of the `default_tools` (`defaultConnectionScopes`), so a default tool's scopes are always granted by the connection it creates; a tool outside the default needs an agent that selects it. Narrowing a default to what a task needs is the agent author's selection. That is how the shipped lists are built, not a rule they are held to: an integration may default to less than it exposes.

Two guards keep a declared default usable:

- **Write-path policy** (`findUnexposedDefaultTools`, `@appstrate/core/integration`, one of the `checkManifest` rules): every path that writes an integration manifest (create, save, file write, import — a bundle's root package only, `assertBundleRootConforms` — publish, restore, fork), and the system-package build, refuse a `default_tools` name the platform judges unexposed. Which names are unexposed depends on `source.kind`:

  - every source: a name withheld from the agent surface, that is one `hidden_tools` lists, the name of a connect tool, or the upload companion of a hidden `api_call`;
  - `none`: a name outside the catalog (`resolveIntegrationToolCatalog`). `integrationManifestSchema` itself refuses it when every `_meta` key of the manifest is in the `dev.appstrate/` namespace (a manifest with no `_meta` counts; another vendor's key may supply tools);
  - `local`: a name outside the manifest's own `source.server.tools`, checked synchronously in the same function (the catalog is inline, no server payload is read). A source that declares no `tools` is judged on the names its manifest hides only, since the server's catalog is known at run time;
  - `remote` with a `tools_policy`: a name outside the manifest's own catalog. This is stricter than AFPS §7.8 (there a `remote` catalog is the endpoint's and `tools_policy` a sparse table over it), because that table already bounds what an agent can select by name (`unknown_tool`). A default outside it names a tool no agent could pick, so the typo is reported to the integration author;
  - `remote` without a `tools_policy`: judged on the names its manifest hides only. The endpoint's catalog is unknown before a run, and a name the endpoint does not serve selects nothing (the run records the selected tools that are unavailable).

Off the schema, a stored manifest that names such a tool still loads; its next write is refused until the entry is removed from the default or the tool is declared — in `source.server.tools` for `local`, in `tools_policy` for a `remote` endpoint that serves it.

- **Conformance test** (`apps/api/test/unit/services/system-package-default-tools.test.ts`): for every shipped integration with a callable surface, the default is a non-empty list of names, each name is a tool the integration exposes, and every scope a manifest requires (an auth's `required_scopes`, a tool's `tools_policy.*.required_scopes`) is one its auth's `scope_catalog` declares. It does not require a default to cover the whole surface.

### An agent must be able to call something

**Zero callable tools is a broken agent, refused at both ends**: a _declared_ integration whose effective selection exposes nothing callable is a contract violation, not a degraded mode.

This includes `tools: []`, an absent selection with no `default_tools`, and a non-empty selection whose tools are all hidden or absent from a known resolved catalog. Leaving it declared-but-unusable makes the model improvise unauthenticated HTTP instead of stopping. Two gates, one rule:

- **Wherever a version is frozen** (`requireCallableTools` in `apps/api/src/services/integration-scope-validation.ts`) — cutting a version, ZIP/GitHub import, `.afps-bundle` import, and the initial snapshot the create routes take (`createVersionSafe`, `routes/packages.ts`) refuse the manifest with a `no_tools_selected` field error on `integrations_configuration.{id}.tools`, naming the two ways out: select a tool, or drop the `dependencies.integrations` entry. This is where the author can still fix it. The create routes themselves keep ACCEPTING the empty manifest — the editor's flow passes through it — they simply do not freeze a version from it.

  A self-contained `.afps-bundle` is judged before its first write against the catalog that will exist after a successful import: existing and carried versions form one resolver input, forward-only version policy is simulated in bundle order, and `latest` movement is included. Existing system packages stay canonical because carried copies are ignored by both validation and import.

- **Runtime backstop** (`refuseStartOf`, `apps/api/src/services/run-loop/tool-sources/index.ts`) — one verdict for every source (a local runner, a remote server, the platform's own tools, no server at all): an integration that gives the run nothing to call, its `api_call`s counted and with no tool to report as unavailable, fails to start (`noToolExposedError`). The run's log warns of an optional one and the run goes on; a required one stops the run.

  When every tool is lost to a block, a missing approval or the listing, the integration starts with no tool and the run is degraded, each lost tool recorded with its reason, under `tools: "*"` too. Still needed: a draft can be run straight from the editor without ever being published, and the gate does not judge stored versions.

### Integrations without auth, and unbound ones

The two gates leave no run undecided. An integration declaring **no** `auths` (AFPS §7.2, `isUnauthenticatedIntegration`) binds no connection: the connection resolver skips it whatever `required` says — no snapshot key, no warning, no error — and the spawn resolver emits ONE spec without `connection`, nothing injected, its tools judged when it starts like any other's.

The spec is suppressed (`resolveDeliveries` → `null`, `integration-spawn-resolver.ts`) only when the integration declares an auth and no accessible connection resolves — and readiness already judged that run: the connection resolver (`integration-connection-resolver.ts`, which receives the integrations switched off in the space as `inactive`) refuses it with `not_connected` or `integration_not_active` for an integration the agent marks `required`, and otherwise starts it with that integration bound to none (`"<id>": []`), the launch answering a warning; the spawn resolver drops it as `not_active` when switched off, else as `unbound`. So every "no spec emitted" path is already decided, by a different, more precise verdict.

What the publish gate actually buys is **timing and attribution**: it refuses the manifest at the one moment the artifact is still editable, naming the `integrations_configuration.{id}.tools` key the author wrote, instead of once a run has started. A published version is immutable, so after the fact the only remedy is cutting a new one.

The gate reads the **pinned** integration manifest, not the integration's live draft: it resolves each `dependencies.integrations.{id}` spec through `resolveRunIntegrationVersions` — the same resolver that freezes `runs.resolved_integration_versions` — so callability at publish means what it will mean in a run. An agent pinned to `^1.0.0` whose v1 declares `default_tools: ["api_call"]` publishes fine even after the integration author drops `default_tools` from their draft. A pin that resolves to nothing (never published / unsatisfiable) leaves the entry **unjudged**: that run fails loud upstream with `dependency_unresolved` (422), and a gate that blocks a legitimate publish would be worse than one that defers to the backstop. Tool/scope subset checks use that same pinned manifest and its inline `source.server.tools` catalog.

**Draft saves are deliberately NOT gated.** The editor passes through the empty state between "add the integration" and "tick a tool", autosaving in between; refusing it there would make the editor unusable. `POST /api/packages/agents` and `PATCH /api/packages/agents/{scope}/{name}` therefore run every other check but not this one.

### The wildcard `tools: "*"`

**AFPS §4.4 wildcard `tools: "*"`** (opt-in, AFPS §7.8): when the integration manifest declares `allow_undeclared_tools: true`, the agent MAY set `tools: "*"` to forgo per-tool selection and accept every tool the upstream MCP server advertises at runtime. The platform emits `IntegrationSpawnSpec.toolAllowlist === undefined` for this case, which means "no allowlist" where the run's tools are exposed.

Required OAuth scopes are computed as for a written list, with `"*"` standing for every `tools_policy` entry: the auth's `required_scopes` ∪ the scopes of every `tools_policy` tool the space does not block ∪ the agent's `scopes`. Tools the upstream server advertises but `tools_policy` does not declare contribute none. The integration's `hidden_tools` filter still runs, and the spawn resolver additionally unions the `connect.tool` login primitive's name into `hiddenTools` under wildcard so the credential-acquisition tool is never exposed to the agent's LLM.

Zero-trust preserved: the agent author cannot bypass the policy table unless the integration author explicitly authorized the pass-through.

### Where selection and scopes are enforced

- **Import-time (`apps/api/src/services/integration-scope-validation.ts`)** — `POST /api/packages/agents`, `PATCH /api/packages/agents/{scope}/{name}` and ZIP import refuse manifests whose `integrations_configuration[id].tools[]` selection includes an undeclared tool, or whose `scopes[]` selection escapes the `auths.{key}.scope_catalog` (per target auth). Field paths surface as `integrations_configuration.{id}.tools` / `integrations_configuration.{id}.scopes`. Configuration without a matching dep is rejected at manifest validation (the dep table is the canonical "is this integration declared" gate).

  The `requireCallableTools` option adds the zero-callable gate and the `auth_key`-serves-no-selected-tool gate on top, and is opt-in per call site: **on** for publishing a version, for `POST /api/packages/import`, and for `POST /api/packages/import-bundle`, **off** for draft writes (see "Zero callable tools" above).

  On `/import-bundle` the gate runs as a pure-read preflight in `handleImportBundle` (`services/bundle-import.ts`), before conflict detection and before the first write, so one invalid agent aborts the **whole** bundle with no rollback; each field error's message is prefixed with the offending `{packageId}@{version}` identity. Existing and carried integration versions are resolved as the post-import union; system package bytes carried by a bundle never override the platform's canonical system catalog.

- **OAuth connect (`connectScopes` in `apps/api/src/routes/integrations.ts`)** — a connect kickoff requests the auth's `required_scopes` ∪ the caller-supplied scopes, plus, on a reconnect (`connection_id`), what that connection already holds, so re-consent never silently shrinks it. A kickoff that sends no `scopes` for a new connection requests `required_scopes` ∪ the scopes of the integration's `default_tools` (`defaultConnectionScopes`), tools blocked in the space aside; an empty list requests `required_scopes` alone, which is what a readiness item of an agent needing no scope carries.

  `required_scopes` is the baseline of every connection of the auth: identity (`openid`, `email`) and refresh (`offline_access`) scopes.

  Other agents' needs are never added: a `needs_reconnection` item carries no `required_scopes`, and an agent short of scopes gets `insufficient_scopes`, and a `remedy`: `rebind_by_admin` under an admin pin or an enforced default, `rebind_by_schedule_owner` for a schedule override, else `upgrade_or_new` when the caller owns an identified connection and `new_connection` otherwise. An in-place upgrade widens every agent using the connection, so it is only ever the user's explicit choice.

- **Blocked tools (`scopesContributedByTools`, `packages/core/src/integration.ts`)** — a tool blocked where the act happens (the organization's blocks plus the space's; at the organization's level its own alone) contributes no scope: not to a kickoff's default, not to what an agent needs from a connection (`requiredScopesForAgent`, read by the resolver and the readiness), not to the dashboard's scope picker.

  Which tools of an `api_call`/`api_upload` pair a selection still gets once names are blocked or hidden is one rule, `apiCallGrant` (same file), which the spawn resolver and the scopes both read: a picked `api_upload` that is not withheld brings its `api_call`, a withheld `api_call` takes its `api_upload` with it, and a withheld `api_upload` picked without its `api_call` brings nothing. A selection left with none of its tools by that rule starts nothing: no spec, no drop, `required` or not, the run being degraded through `metadata.unavailable_tools`.

  A scope an allowed tool also needs stays, as does one the caller or the agent's `scopes` names; a tool awaiting approval keeps its own. Unblocking changes no connection: an agent short of the scope gets `insufficient_scopes` at its next resolution, with its remedy. The `excess_scopes` check counts a blocked selected tool's scopes as asked for, so a block never makes a bound connection too broad.

- **Runtime (`apps/api/src/services/run-loop/tool-sources/exposure.ts`)** — `IntegrationSpawnSpec.toolAllowlist` (an array by default; the platform builds it from the EFFECTIVE selection — `integrations_configuration[id].tools` when present, otherwise the integration's `default_tools` — OR `undefined` for the AFPS §4.4 wildcard form `tools: "*"`) decides, on the platform, which tools the run's LLM is given: only those the author selected, never one of the integration's `hidden_tools`.

  The sidecar is sent none of this and serves every tool of its runners, since runs sharing a sandbox each have their own selection (`docs/architecture/RUN_TREES.md`, "Shared sandbox").

  The spec also carries `blockedTools` (the names the space blocks, for every integration source) and `approvedToolFingerprints` (name → approved definition fingerprints, `[]` = none approved), which names the gated tools: every selected tool the organization approved (declared or not, on a closed or an open catalog; under an open wildcard, every approved tool) plus every selected undeclared tool of a closed catalog. A blocked tool is dropped, and a listed tool of that map is exposed only when the fingerprint of its raw definition is among its approved ones; a tool absent from the map (declared or open-catalog, with no approval) is never gated. Past `OBSERVED_TOOLS_MAX_COUNT` gated names, the extra ones are hidden rather than left ungated.

  A selected tool left out is recorded on the run by the platform (`recordRunObservedTools`; reasons `not_listed`, `hidden_tools`, `blocked_in_space`, `definition_not_approved`, and those the sidecar's readiness report gives for a tool it cannot serve, `unavailable_tools`: `name_collision`, `invalid_definition`, `listing_too_large`, SIDECAR.md "Relayed tools on `/mcp`"); a call to it answers that the tool is unavailable, with its reason (`packages/runner-pi/src/tool-source.ts`).

  The sidecar's report is not trusted: the platform keeps only the tools under the runner's namespace, stamped with its integration (`exposeReportedTools`, from `local-source.ts`), logs the others (`A run's sandbox reported tools that are not its integration's`), and applies the rule above to the rest (`specToolExclusion`); its remote and `api_call` tool sources expose their tools through the same function (`exposeSpecTools`).

  Every source is judged by the name its server lists, the one the stored listing, the selection, the blocks and the approvals hold; the name a run calls it by is sanitised from it, and never compared. A server's listing is bounded before the selection is applied, whatever its source: its first `OBSERVED_TOOLS_MAX_COUNT` tools count (a local one's also within `OBSERVED_TOOLS_MAX_BYTES`), so a tool selected past them is unavailable, `not_listed` from a remote server and `listing_too_large` from a local one. A selection of all tools (`"*"`) resolved at run time against a closed catalog version exposes only declared and approved tools, each approved one only at an approved definition.

  `undefined` (wildcard) disables the allowlist filter so every upstream tool surfaces; the login tool of a `connect.tool` auth is still hidden via `hiddenTools`.

  So are the names of the integration's own `api_call`/`api_upload` tools, whether or not the run is served them (a blocked one stays in `blockedTools`): a server's tool listed under one is never exposed. An empty `[]` does not mean "spawns but exposes nothing": `noToolExposedError` fails the integration (see "Zero callable tools" above).

- **UI (`apps/web/src/pages/integration-detail.tsx` + `apps/web/src/components/package-detail/agent-integrations-block.tsx`)** — agent-install scope diffs are computed **client-side** via `requiredScopesForAgent` (`@appstrate/core/integration`) using the installed-agents snapshot already in the React Query cache, avoiding an extra round-trip. A missing scope is remedied by default with a new connection carrying the agent's scopes; upgrading the existing one (the kickoff with `connection_id`, which keeps what it holds) is a secondary action the user confirms, since it reaches every agent bound to that connection.
- **Agent editor (`apps/web/src/components/agent-editor/integration-tool-picker.tsx`)** — agent authors pick per-integration tools and OAuth scopes directly in the editor's Integrations section. The picker fetches the integration manifest via `useIntegrationDetail`, renders a checkbox grid for `manifest.tools_policy.*` (with each tool's `required_scopes` displayed for transparency) and another for `auths.*.scope_catalog`.

  Quick-action buttons `Select all` / `Select none` cover the common cases. `Select all` leaves out a tool the agent could not call: one the space blocks, and, among those of `@appstrate/platform`, one a run gives only to an agent of its person's own space or only to their assistant (`platformToolForAgent`). When the integration declares `allow_undeclared_tools: true`, the picker also renders an "Include all upstream tools (advanced)" toggle that sets `entry.tools = "*"` and hides the per-tool checklist + api_call rows (scopes then come from `required_scopes` and every `tools_policy` entry, see the OAuth connect wildcard path).

  `ResourceEntry` carries optional `tools?: string[] | "*"` + `scopes?: string[]`; `setResourceEntries('integrations')` writes via `writeManifestIntegrations`, splitting the version into `dependencies.integrations[id]` and the tools/scopes into `integrations_configuration[id]`. The `"*"` literal round-trips verbatim — never spread as a string into `["*"]`.

- **Refresh-time scope narrowing (`apps/api/src/services/integration-token-refresh.ts`)** — when an OAuth refresh response echoes a `scope` field, the refresh overwrites the connection's `scopes_granted` column (OAuth 2 §5.1 authoritative grant), narrower or not, and leaves `needs_reconnection` alone: a narrowed grant is not a dead credential. Coverage is judged per agent at run resolution (`integration-connection-resolver.ts`), which refuses an agent whose selection the stored grant no longer covers with `insufficient_scopes` while agents it still covers keep running on the same connection.

  Responses that omit `scope` entirely (the common case — OAuth 2 says "same as before") leave `scopes_granted` untouched. A refresh that changes the set writes the audit event `integration.connection.scopes_changed` (actor `system`, `scopesGranted` before and after). A connect records what the consent was asked for: `scopesRequested` on `integration.connection.created` and `.reconnected`.

`authorized_uris` is the URL boundary: the MITM enforces no per-tool URL envelope. Scopes are what an agent needs, never a ceiling. The one per-agent narrowing of a call is `integrations_configuration.<id>._meta["dev.appstrate/api"]` (`@appstrate/core/api-access`), which `proxyCall` applies to `api_call` and `api_upload` made for a run, not to MCP tools.

## AFPS Integrations — remote HTTP MCP support

Integrations declare `source.kind: "remote"` + `source.remote: { url: "https://…/mcp/v1", transport: "streamable-http" }` to be backed by a remote Streamable HTTP MCP server (e.g. Google's `gmailmcp.googleapis.com/mcp/v1`, Anthropic-hosted MCPs, Composio, Linear, …).

The remote source has no bundle, no MITM listener, no CA cert. No sandbox takes part: the platform process hosting the run's loop opens one Streamable HTTP MCP client for the run (`services/run-loop/tool-sources/remote-mcp-source.ts`, over `createMcpHttpClient` from `@appstrate/mcp-transport`), and every exchange goes through the credential proxy's core on the run's bound connection, the path a call outside a run takes (`services/credential-proxy/remote-tools.ts`), which injects the credential and journals the exchange as a connection call of the run.

An exchange the server refuses the credential on, or whose answer exceeds the bound, fails alone and ends that client; the next call opens a new one, once, with the credential as it then stands.

The server's tools are listed when the session opens and again on each such reopening: a tool listed with another definition, or no longer listed, is refused for the rest of the run, while the others keep working, and the definitions the model was shown never change mid-run. Spawn-side propagation in `apps/api/src/services/integration-spawn-resolver.ts` (drops `httpDelivery` for `isRemoteHttp`).

AFPS also allows `transport: "sse"`, which the platform does not open: writing such a manifest is refused on `source.remote.transport` (`findUnsupportedRemoteTransport`), and a stored one is refused at launch with `integration_transport_unsupported` when the agent marks it `required`, else left out of the run with a warning of that code.

### Servers without authentication

**Unauthenticated integrations (AFPS §7.2).** An integration omitting `auths` (a public MCP server) needs no connection: readiness reports `connection_required: false`, the integration detail `proxy_connection.status: "not_required"`. Its spec carries no `connection`, so the platform reads no credential and opens the remote client injecting nothing, through the egress guard (`directMcpOperation`).

Outside a run a Streamable HTTP one (an SSE one is not listed outside a run) is listed and called with no connection, through the path the server sync uses, without the credential proxy (`directMcpOperation`, `services/credential-proxy/mcp-over-proxy.ts`):

- every hop is egress-guarded, and plain `http` is refused to an untrusted host;
- a 307 or 308 keeps the body on the same host only (a 301, 302 or 303 becomes a body-less `GET`, and a cross-host redirect drops the body, by design);
- `Mcp-Session-Id` never crosses an origin;
- the exchange is bound as the proxied path's is;
- failures are typed as on the proxied path (`403 blocked_target`, `502 upstream_unresolvable`, `502 upstream_unreachable`, too many redirects included, `504 upstream_timeout`);
- the server's 401, or 403 with `error="insufficient_scope"`, is a `502 upstream_authentication_required` (`upstream_status`) and flags nothing, a bare 403 a `bad_gateway` (the predicate the optional connection below shares, `asksForCredential`);
- on the tool routes activation is re-checked before each exchange and a `connection_id` is refused (`credential_not_found`) before any (the sync ignores it).

Journaling: see **Call journal**.

A server answering with a challenge leaves it unavailable, never authorized ad hoc. `source.remote.url` is stored as the user gave it: it is package configuration, visible to its readers and exported with it. Declaring `variables` without `auths` is refused on the write paths (`findConnectionlessVariables`): this platform holds variables on a connection, made on an auth method.

### Connection requirement

**Connection requirement (`_meta["dev.appstrate/connection"]`).** `{ requirement: "required" | "optional" }` (`CONNECTION_META_KEY`, `@appstrate/core/integration`) is the integration's one statement of what it asks of a connection.

- `required`: it cannot operate without one (the resolver judges it even with no selection).
- `optional`: a remote server that serves MCP without a credential and accepts one.
- Absent: neither, a connection when the agent's selection needs one.

  `connectionRequirement` reads it on a manifest that passes the write rule `findInvalidConnectionRequirement` (`{ requirement }` and no other key; either value needs auths; `optional` needs a remote source, no auth marked `_meta["dev.appstrate/auth"].required` and a URL rendering without a connection); with no valid key, an auth carrying the per-auth flag `_meta["dev.appstrate/auth"].required: true`, the spelling system integrations use, reads `required`. That flag contradicting `optional` is the one conflict left, refused at the write. `isConnectionOptional` is the requirement `optional`.

**The rule**, stated once in the connection resolver (`servedWithoutConnection`, `services/integration-connection-resolver.ts`): with no layer binding a set, no `auth_key` the agent requires and no candidate connection at all, the integration is served without a credential, unless its selection is a non-empty list made only of `api_call`/`api_upload` tools (then `not_connected`, as for any integration); the resolution lists it in `servedWithoutConnection` and warns `integration_served_without_connection` (readiness: `source: null`, no error). Every other outcome answers as for any integration.

Which tool needs an account is the server's to say: outside a run, an exchange without a credential it answers `401`, or `403` with `error="insufficient_scope"` (MCP 2025-11-25), is `502 upstream_connection_required`, carrying the `not_connected` item, its `required_scopes` joined by the challenge's `scope` values its auth's `scope_catalog` declares (all without a catalog, `partitionScopesByAuthCatalog`) (`mcpServerFailure`, `services/credential-proxy/mcp-over-proxy.ts`); a bare `403` is `bad_gateway`.

**The doors**: the proxy verdict `optional`; `GET /api/credential-proxy/tools`, `POST /api/credential-proxy/tools/call` and the server sync reach a Streamable HTTP server directly (`directMcpOperation`); a run gets a spec with no connection (`resolveRunConnectionsOrError` hands the ids to the spawn resolver); a remote run (`POST /api/runs/remote`), whose runner calls no server without a credential, resolves with `noServeWithoutConnection` (its readiness preflight and `createRun`), so the rule never applies there: the integration is `not_connected` as any other, a 409 when required. `api_call` (`/api/credential-proxy/proxy`) always injects a connection's credential or refuses; a run served without a connection gets no `api_call` tool, and a mixed selection's dropped `api_call` is not reported in `unavailable_tools` (no reason names it).

Discovery never proposes `optional`: a proposal with auths states `requirement: "required"`, an open server whose RFC 9728 metadata names its URL included, as for a challenge, and its `authentication_from_metadata` warning says how to opt in (that one value set to `optional`).

### Listing a server without a connection

**A server read without a connection (listing, identity).** The two reads of a remote server that call no tool, the tool-snapshot refresh (`POST /api/integrations/{packageId}/tool-snapshot/refresh`) and the server sync (`POST /api/integrations/{packageId}/discover`), apply the rule above to any integration declaring auths, required connection included: they pass `serverRead` to `resolveRemoteConnection` (`services/credential-proxy/remote-tools.ts`), which sets it on the proxy requirement (`IntegrationRequirement.serverRead`), and `servedWithoutConnection` reads it as it reads `optional`.

With no layer binding a set and no connection in the caller's reach (under `credential-proxy:call-own` alone, the caller's own connections), the server is read without any credential through `directMcpOperation`, as an MCP client lists a server before signing in; a `401` or `403 insufficient_scope` is `502 upstream_connection_required` carrying the `not_connected` item, a bare `403` `bad_gateway`. A choice to make, a connection to reconnect or a named `connection_id` never falls back, and a server URL built from a connection's variables (`isVariableTemplate`, AFPS §7.12) is never read so (`credential_not_found`, the sync's `integration_not_connected`).

The listing is recorded on the shared snapshot target (`connection_id` null). It judges the catalog of a caller none of whose connections has a listing: `toolSnapshotConnectionIds` names the shared target beside the caller's connections, and `readToolSnapshots` (`services/integration-tool-snapshot-reads.ts`) drops it once one of those connections has a snapshot, so the detail's `tool_snapshot` and `tool_catalog` and the space's tool policy read the caller's own listings alone. The organization's admission and review judge its tools as any listing's. Nothing else changes: a tool call, `api_call`, the tool search and a run still require a connection, and an approval is of a (name, definition) whatever listing showed it.

### Bound to the runtime

**Bound to the runtime (`_meta["dev.appstrate/platform"]`).** This key (`PLATFORM_META_KEY` in `@appstrate/core/integration`), its value a JSON object (`{}`; any other value binds nothing), binds an unauthenticated remote integration to the runtime: `isRuntimeBoundIntegration` is the one predicate the spawn resolver, activation, the write rule and the CLI (`apps/cli/src/commands/run/remote-mcp.ts`) read, never the package id. The spawn resolver marks the spec `server.platformEndpoint`, which is what the platform's tool sources read (`apps/api/src/services/run-loop/tool-sources/index.ts`): its tools are served in-process (`platform-source.ts`), never from a URL; the CLI reaches the run's MCP server on the instance it reports to, each request signed with the run secret as its events are.

The manifest schema accepts the key only on a `source.kind: "remote"` integration without `auths`, and only a system package may carry it, because the platform serves that integration's tools with the run's authority (the run token is never sent to the integration's own endpoint): creating or updating an organization integration that carries it (its manifest or its `manifest.json` file), forking one, and importing a bundle in which any non-system package carries it, dependencies included, answer `400` (`findRuntimeBinding`).

`@appstrate/platform` is the one integration that carries it: its `source.remote.url` is a reserved `.invalid` host (RFC 6761), which a runtime unaware of the binding cannot reach, so it leaves the integration unbound. Its tools and `default_tools` are in its manifest (`scripts/system-packages/integration-platform-1.6.0/manifest.json`). Those that act in Appstrate are the platform MCP server's own, not the run MCP server's: [RUN_TREES.md, "A run that acts in Appstrate"](RUN_TREES.md#a-run-that-acts-in-appstrate).

### Protocol eras and calls

**Protocol eras.** `createMcpHttpClient` speaks both MCP eras (2026-07-28 `server/discover`, 2025 `initialize`) and caches a legacy verdict per endpoint (origin and path); the tool snapshot, the editor's identity read (`POST /api/integrations/{packageId}/discover`, which lists no tool) and the out-of-run proxy share its session (`withMcpSession`, `remote-tools.ts`). The mechanism is documented once, in [`packages/mcp-transport/README.md`](../../packages/mcp-transport/README.md#createmcphttpclienturl-options); `McpHost` logs the negotiated era in its `upstream_registered` line. Which listed definitions a run serves, and how a result's lone `structuredContent` reaches the model: SIDECAR.md "Relayed tools on `/mcp`". The discovery probe reads `server/discover` (or `initialize`) without a credential when the server answers it, and proposes its `title`, `description`, `websiteUrl` and `icons`.

**Calling a remote server.** The client's contract is the README's, linked above; what the platform adds:

- **Parameters mirrored as headers.** A call outside a run opens a session that lists nothing, so `callRemoteTool` hands it the declaration of the cached catalog, kept as the server wrote it (`headerParameters`, before sanitising). With no cached catalog the call goes without the headers, and a server that requires them has the client list its tools and resend.
- **An answer that is not a result.** The platform announces neither tasks nor an answer to a server's questions. `mcpServerFailure` says what came back: a request for more input, a task (the server may be running it, so a second call could run it twice) or a malformed result is `bad_gateway`. A capability the server requires (-32021) or a page the user has to open (-32042) stays `upstream_mcp_error`, its `detail` giving the page's address when it is an `https:` one. That address is the server's own, unchecked: only the user may decide to open it. A run gives the model the same sentences.
- **A file inside the answer (`_meta["dev.appstrate/files"]`).** Some servers answer a file as base64 in a field of their JSON, where MCP has a form for a file (an embedded `resource`). The integration names the field, per tool: `{ tools: { <tool>: { result: { data, mime_type?, name? } } } }`, JSONPaths in the notation of `identity_claims`, `data` made of member names only (`@appstrate/core/mcp-result-file`; write rule `findInvalidFilesMeta`). `embedResultFile` turns such an answer into that resource and takes the base64 out of its text and `structuredContent`; from there it is any other result: a workspace file under `resources/`, or without a workspace its text, or its type and size.
  - A run's remote source (`resultFiles` on the spawn spec) and `appstrate run --local` apply it. A call outside a run relays the answer as the server sent it.
  - The answer of a declared tool is read under 28 MiB (10 MiB of file in base64, twice: servers repeat their JSON as text and as `structuredContent`) instead of 2 MiB, or the proxy's `max_response_bytes` when lower, and its call takes a slot of the run's ceiling on calls in flight, with the `api_call`s.
  - An answer that fails, lacks the field or whose field is not base64 reaches the model unchanged.
  - Not read for a local source: its server can answer the MCP form itself.

### Remote or local

Trade-off vs. local stdio runners — defence-in-depth coverage:

| Niveau 2 layer         | stdio runner        | Remote HTTP MCP |
| ---------------------- | ------------------- | --------------- |
| Install validation     | yes                 | yes (same path) |
| OAuth scope union      | yes                 | yes (same path) |
| `tools/list` allowlist | yes (`exposure.ts`) | yes (same path) |
| UI                     | yes                 | yes (same path) |
| Refresh-time shrink    | yes                 | yes (same path) |

Other deltas: no `.afps-bundle` signing surface, every tool call exits the perimeter (no air-gapped self-host), the per-call audit trail collapses from "raw upstream HTTP" to "MCP tool call". Operators pick per integration based on trust model — `source.kind: "remote"` is the right choice for managed/upstream-trusted MCPs; `source.kind: "local"` (with `source.server.type` being `node|python|binary|uv`) stays the right choice for sandboxed local execution where the MITM gives you a meaningful security boundary.

Reference integration: `@appstrate/gmail-mcp` (source under `scripts/system-packages/integration-gmail-mcp-*/`) — Gmail backed by Google's official remote MCP. The same tool catalog as Google's hosted server — no count is quoted here because the catalog is upstream-controlled and the conformance monitor, not this document, is what keeps the two equal — with per-tool `tools_policy.{name}.required_scopes` driving the niveau 2 scope inference (gmail.readonly | compose | labels | settings.basic | modify spread across the catalog). The Google packages connect to `/mcp/v1self`, the endpoint for clients that do not declare MCP elicitation: on `/mcp/v1` Google answers a call that needs the user's approval with `MissingRequiredClientCapability`. `@appstrate/google-people-mcp`, read only, is the exception: the People API serves `/mcp/v1` alone.

## AFPS Integrations — connection variables (AFPS §7.12)

An integration whose upstream is chosen per connection — a self-managed GitLab, a Coolify instance, a self-hosted Twenty — declares top-level `variables.schema` (string properties, every one `required`) and references the values as `{$variable.<name>}`. Reference packages: `@appstrate/gitlab-mcp`, `@appstrate/twenty-mcp`, `@appstrate/coolify-mcp` (`scripts/system-packages/integration-{gitlab,twenty,coolify}-mcp-1.0.0/`). The authoring rules — grammar, where a placeholder may appear, the origin rule for `authorized_uris` and for the delivery templates of an `oauth2` or `connect` auth — are in `docs/guides/writing-an-integration-with-connect.md` → "Connection variables"; the manifest shape is enforced by `@afps-spec/schema`, and `findUnevaluableExpressions` (`@appstrate/core/integration`) refuses a reference to an undeclared variable on the write paths.

### Storage

**Storage.** `integration_connections.variables` (`jsonb`, `NULL` ⟺ the integration declares no variables) holds the values the user submitted, in plaintext. They are not credentials: they may be displayed (connection rows show them under the label) and logged. They are written in the same statement as the credential, at creation and at reconnect, so a stored credential is never paired with values naming another upstream. The values name the instance the connection's account lives on, so a reconnect to other values is refused like one to another account — 409 `identity_mismatch` from `persistCredentialBundle`, the row untouched — and another instance is a new connection.

A reader takes the values from the statement that read the ciphertext it decrypts (`loadAccessibleConnectionById` and `selectAccessibleConnection`, `services/integration-connections.ts`), so it never pairs a credential with values a concurrent reconnect wrote; a token refresh rewrites the ciphertext alone and leaves the values. That refresh is pinned to the connection as its caller read it (`RefreshTarget`, `services/integration-token-refresh.ts`): under the refresh lock the row must still carry the same `client_ref` and `oauth_resource` (the variables need no check: a reconnect cannot change them), and the write-back is a compare-and-set on the `client_ref` and the ciphertext it refreshed; otherwise nothing is exchanged or written, the refreshed token is discarded, and the refresh answers retry (`connection_changed`).

A remote MCP exchange goes through the credential proxy (`proxyCall`), which reads the connection and renders its `authorized_uris` for each exchange; the credential is sent only to a URL inside that list, on the first hop and on every redirect hop (`fetchApiCall`, `packages/afps-runtime/src/resolvers/api-call-engine.ts`).

### Validation at connect

**Validation at connect.** `POST /api/integrations/{packageId}/auths/{authKey}/connect/fields`, `…/connect/oauth2` and the hosted portal's `POST /connect/submit` take `variables`. They are validated with AJV against `variables.schema`; then every URL template the chosen auth uses (`source.remote.url`, its `issuer`) must render and pass `checkEgressUrl(url, { requireHttpsForUntrustedHost: true })`, and every `authorized_uris` entry of the auth must render. A failure is a 400 `validation_failed` on field `variables.<name>` with code `unrenderable_variable`; missing variables for an integration that declares them, or variables for one that declares none, are a 400 too.

On the hosted portal an oauth2 auth of such an integration does not redirect straight to the provider: `GET /connect/start` lands on `/connect`, which collects the variables (prefilled from the reconnected connection, else from each `default`), and `POST /connect/submit` begins OAuth with them and answers `{ ok: true, redirect_url }`. The page starts one authorization request: a submit that begins it spends the page cookie's jti and clears the cookie, and only a refusal that leaves the form usable (a variable to correct) hands the jti back. `POST /connect/submit` is rate-limited per IP and `…/connect/oauth2` per caller. `GET /connect/context` carries `variables: { schema, values }`, `null` when the integration declares none.

### Rendering, per connection

**Rendering, per connection.** A URL-valued field renders through `renderUrlTemplate` (`@appstrate/afps-shared/connection-variables`), by substitution and concatenation, never by resolving one part against another:

- URL form (`{$variable.base_url}/api/v4/mcp`) — the value must be an absolute `http(s)` URL with a host and no userinfo, query (an empty `?` included), fragment or `*`. Without a template path it renders as the WHATWG serialisation of the value; with one, as its origin and path with every trailing `/` removed, then the template path — `https://git.example.com/gitlab/` renders `https://git.example.com/gitlab/api/v4/mcp`.
- Host form (`https://{$variable.tenant}.example.com/mcp`) — the value is one or more `.`-separated labels of 1 to 63 letters, digits and `-`, none starting or ending with `-`; the rendered host is at most 253 characters.

The platform uses the WHATWG serialisation of a rendered URL, which lowercases its host, and matches and egress-checks a host as the WHATWG parser reads it (`0x7f000001` is `127.0.0.1`).

The renderer does not demand `https`: the egress check does, and accepts `http` only for a host listed in `EGRESS_ALLOW_INTERNAL_HOSTS` — the operator designation §7.12 allows. Value templates (`delivery.http.value`, `delivery.env.*.value`, `delivery.files.*.value`) substitute the raw value, as for a credential field (`renderCredentialTemplate(template, bag, { variables })`).

`authorized_uris` entries render through `renderAuthorizedUris(patterns, bag, variables)` (`@appstrate/afps-shared/authorized-uris`): a URL-form entry follows the URL-form value rules and renders as origin + path, every trailing `/` removed, then the suffix (a bare entry renders the value URL itself); in the authority form the variable fills the host, alone or before literal labels, under the host-form rules. An entry that does not render is dropped and an emptied list refuses every credentialed call, exactly as for `{$credential.<field>}` entries.

The spawn resolver (`integration-spawn-resolver.ts`) renders `source.remote.url` inside the per-connection loop (`renderConnectionRemoteUrl`) and puts it through the same egress floor as a declared URL (`remoteUrlRefusal`). A connection whose URL does not render is dropped with `remote_url_unrenderable`, one whose rendered URL the guard refuses with `remote_url_blocked`.

A bound set is spawned whole or not at all: when several connections are bound to the integration and any one of them is dropped, every other member is dropped too, with `bound_set_incomplete`, so a call meant for the lost connection never runs on a survivor — the integration then spawns nothing for the run, and the drops travel back with the specs for the caller to surface. When every member renders, each spec carries its own URL, so N connections to N instances open N MCP clients.

The connection's variables reach every other renderer as well: the delivery renderers, the `authorized_uris` the sidecar's credential policy and the runner egress allowlist match against, the integration credentials resolver, the credential proxy (`services/credential-proxy/integration-resolver.ts`) and the CLI-side `api_call` resolver (`packages/afps-runtime/src/resolvers/integration-api-call.ts`).

### Authorization servers and OAuth clients

**Per-connection authorization server.** `hasPerConnectionAuthServer(manifest, auth)` (`services/integration-manifest-helpers.ts`) is true for an `oauth2` auth whose `issuer` is a URL template, and for every `oauth2` auth of an integration whose `source.remote.url` is one. The user who creates the connection, not the package author, then chooses the authorization server, and the platform treats every URL it renders — or learns from a response to one, including a body, a `WWW-Authenticate` `resource_metadata` parameter, a redirect or a discovery document — as user-supplied: each goes through the SSRF-guarded fetch and egress checks of remote MCP (`ssrfGuardedFetch`, `isBlockedUrl`, `checkEgressUrl`). For such an auth:

- **Client acquisition: CIMD, else DCR** (MCP 2026-07-28 client registration). When the server's validated metadata advertises `client_id_metadata_document_supported` and RFC 9207 `authorization_response_iss_parameter_supported` — any server fetches any document, so the per-server redirect URI alone cannot keep a response of another server out, the required `iss` does —, `APP_URL` is `https` on a public host and `INTEGRATION_OAUTH_CIMD` is not `off` (`presentsClientMetadataDocument`, `lib/integration-client-metadata.ts`), the client is this instance's Client ID Metadata Document for that server: `client_id` = `<APP_URL>/oauth/client-metadata/<base64url(issuer)>.json`, served by `GET /oauth/client-metadata/{document}` and naming the per-server redirect URI `/callback/cimd/<tag>`, a public client — no row, no registration; the URL is the connection's `client_ref`, and the issuer its name encodes is the client's binding (callback `iss`, refresh).

  An auth whose server is the manifest's takes the same per-server document: no `client_id` is ever shared between servers, and every response must arrive on its server's tag.

  Otherwise the client is auto-provisioned by DCR (RFC 7591, public client, PKCE) and keyed by `(org, integration, auth_key, issuer)` — `integration_oauth_clients.issuer` (`docs/architecture/SPACES.md`) — so it reaches every space (a CHECK holds auto-provisioned clients to both axes) and the organization reuses it, its connections are scoped to the organization, and a client belongs to one authorization server and one integration, never shared between two of either, and is presented only to the endpoints of that server's validated metadata.

  Before registering a new one, `pruneUnusedPerConnectionClients` deletes the org's clients of `(integration, auth_key)` bound to an issuer that no connection's `client_ref` names and that are older than an OAuth state (`OAUTH_STATE_TTL_SECONDS`), so whoever opens connect flows cannot grow the table past the clients in use.

  The auth must declare `token_endpoint_auth_method: "none"` (`ensurePerConnectionOAuthClient` refuses it otherwise), so no client assertion is signed; AFPS §7.3 requires one, for a server whose metadata the user controls, to carry the validated `issuer` as its sole audience. An org or space client an admin registers by hand is refused (`assertClientAuth`, `services/integration-connections.ts`), since no single registration could serve servers each connection names.

  A server that advertises neither CIMD the instance can use nor a `registration_endpoint` (a GitLab instance whose administrator turned dynamic client registration off) cannot be connected.

- **The issuer.** A templated `issuer` on a non-remote source is the rendered issuer: RFC 8414 / OIDC discovery against it, with the issuer-equality check, yields the endpoints, and no RFC 8707 `resource` is sent. A templated `source.remote.url` runs RFC 9728 discovery against the rendered URL (`discoverProtectedResourceMetadata`, `packages/connect/src/mcp-oauth-discovery.ts`), in the MCP order: the `resource_metadata` of a `WWW-Authenticate` challenge to an unauthenticated request, then the path-inserted well-known location, then the root one.

  A document is used only when its `resource` is identical, modulo trailing `/`, to the identifier its location was derived from — the rendered URL for the challenge and the path-inserted location, its origin for the root location (RFC 9728 §3.3; the rule holds for every remote source, templated or not) — and otherwise the next location is tried; with none left the connection is refused.

  The authorization server is an entry of the document's `authorization_servers` equal to the rendered manifest `issuer` when the auth declares one (a template over the URL's variables — `@appstrate/gitlab-mcp` declares `{$variable.base_url}`, which covers an instance served under a path prefix), and otherwise one with the rendered URL's origin; with none the connection is refused, so a server the user named cannot advertise `https://gitlab.com` and collect a gitlab.com authorization.

  Endpoints come only from discovery of that issuer — such a manifest can declare none — and for a remote source the RFC 8707 `resource` (the document's) is always sent on the authorize and token requests.

- **Mix-up defence** (RFC 9700 §4.4, AFPS §7.3 _Client binding_). The client's redirect URI is per authorization server: `<integration callback URL>/<tag>` for a DCR row, `<integration callback URL>/cimd/<tag>` for a metadata document — a namespace DCR never registers, so a response on a document's redirect URI only satisfies a document client's state (which requires RFC 9207 `iss`, carried from the metadata the client was chosen on, not re-discovered), never a DCR client's of a server without `iss` — where `tag` is the first 22 characters of `base64url(SHA-256(issuer))` (`authorizationServerTag`, `lib/integration-callback-url.ts`).

  `GET /api/integrations/callback/:tag` and `/callback/cimd/:tag` run the same handler as `/callback`. It refuses a response whose tag differs from the tag of the issuer the state names; a per-server response arriving on the plain `/callback`, or the reverse, is refused too (`mixUpRefusal`, `packages/connect/src/integration-oauth.ts`).

  For every integration OAuth flow, per-connection or not, an `iss` authorization response parameter (RFC 9207) must equal, by simple string comparison, the `issuer` of the validated metadata of the server the request was sent to, and a response without one is refused when that metadata advertised `authorization_response_iss_parameter_supported: true` — a flag stored in the state record when the flow begins. An error response goes through the same checks (`handleIntegrationOAuthError`): its `error` is shown as the provider's only once they pass.

  A server that does not advertise it is still connected, by DCR only: an attacker's server A could then register a client at an honest server B on A's redirect URI and have B's code delivered on A's flow, which only `iss` from B refuses. The exposure is limited to honest servers that send no `iss`, the ones every MCP client without this check connects to; discovery warns (`authorization_server_iss_unsupported`).

- **Refresh** reads the issuer from the client row's `issuer` (or the one a metadata-document `client_ref` encodes) when it is set and from the manifest otherwise; a `NULL` issuer means the manifest's fixed authorization server. The token endpoint discovered for a client-row issuer goes through `checkEgressUrl(url, { requireHttpsForUntrustedHost: true })` again before the refresh token is sent: an unresolvable host fails the refresh transient, any other refusal leaves the connection unrefreshable.
- **Registered client binding** (MCP 2026-07-28 _Authorization Server Binding_). A client an administrator registers is bound to the server the integration declares when its credentials are saved: `integration_oauth_clients.registered_issuer` (the declared `issuer`) and `registered_token_origin` (the origin of the token endpoint, declared or discovered).

  Two facts, since endpoints may sit on another host than their issuer, several issuers may share a host, and an auth may declare endpoints without an issuer. Both `NULL` is "not recorded" and refuses nothing.

  They are written by `createIntegrationOAuthClient`, and by `updateIntegrationOAuthClient` only when it stores credentials; a recorded server always has its token origin, so when an auth declares only an issuer whose metadata does not answer within 5 s (`503 authorization_server_unreachable`) or names no token endpoint (`400`), the save is refused and nothing is stored. Nothing is recorded for an auto-provisioned or adopted client (`ioc_registered_server_is_manual`), nor for a client of a system integration, whose manifest changes with the platform.

  `servesClient` (`packages/connect/src/client-server.ts`) is the one comparison: the same token endpoint origin, and issuers not different when both are known, so a path change on the same origin, or an explicit endpoint replaced by an issuer that discovers the same origin, is no change. It is asked before anyone is sent to a server (`assertClientOfServer`, `409 oauth_client_server_changed`), before a code exchange (`handleIntegrationOAuthCallback`) and before any other token request (`performTokenRequest`: refresh, `connect.login`).

  The client lists carry the verdict as `server_changed`, computed when they are read (`listIntegrationClients`) from the integration's declaration alone, with the same `servesClient`: no metadata is fetched for a list. A token endpoint that only the issuer's metadata names is not seen there; a connect is refused all the same, since it reads the metadata.

- **Registered client of a remote source** (`registeredClientServer`, `services/integration-oauth-provisioning.ts`; `@appstrate/github-mcp`, `@appstrate/gmail-mcp` and the other Google MCP packages). The endpoints are the manifest's, or its `issuer`'s. The authorize request always carries PKCE S256, whatever `code_challenge_methods_supported` declares, and the RFC 8707 `resource`, chosen as for an auto-provisioned client (`resourceOf`): the manifest's (AFPS §7.3: a declared value overrides the discovered one), else the one of the server's RFC 9728 document, else `source.remote.url` without fragment or trailing `/`.

  What the manifest leaves out is read within one 5 s deadline, from the MCP server and the declared `issuer` in parallel; an MCP server that does not answer counts as one that publishes no document. Only an endpoint the manifest leaves to an `issuer` that does not answer refuses the connect (`503 authorization_server_unreachable`, whatever the source).

  The flow is bound to a validated authorization server: the declared `issuer`, else the first `authorization_servers` entry of that document on the origin of the declared `authorization_endpoint`, when its metadata names both declared endpoints (a document proves its own issuer only, so one on another origin could have copied them).

  The metadata of a declared `issuer` must list S256 (`403 authorization_server_pkce_unsupported`), unless the manifest declares it in `code_challenge_methods_supported` (AFPS §7.3: a manual override for a provider that supports PKCE without advertising it); a server found from the declared endpoints is not held to it. The `iss` of either is checked at the callback; the scopes it lists are used only when the manifest names it. When no such server is identified, the connect goes on by the declaration, S256 included (AFPS §7.3: a failed discovery blocks nothing the manifest declares), where MCP 2026-07-28 would refuse. Every other source keeps its declared methods and sends a `resource` only when it declares one.

- **The resource on refresh.** A refresh is a token request, so it sends the RFC 8707 `resource` the token was requested for (AFPS §8.6). Every acquisition stores the `resource` its authorize and code-exchange requests carried in `integration_connections.oauth_resource`, in the write that stores the token (`NULL` when none was sent, and for every non-`oauth2` credential); the refresh write-back leaves it, and `buildIntegrationOAuthRefreshContext` hands it to `performRefreshTokenExchange`. This holds for every `oauth2` connection, per-connection server or not.

## AFPS Integrations — per-run shared workspace volume + MCP Roots

A local integration may opt into a per-run shared workspace volume the agent can read/write. The motivating use case is the clone-edit-commit-push-PR loop in `@appstrate/github-git`: the server's `clone` tool writes to `/workspace/<repo>`, the agent's Pi runtime tools (`Read`/`Edit`/`Bash`) then mutate those files in place, and the server's `commit`/`push` tools read them back. Without a shared volume the agent and the server would see disjoint filesystems.

Opt-in surface (integration manifest):

```jsonc
{
  "_meta": {
    "dev.appstrate/workspace": {
      "mount": "/workspace", // absolute POSIX; rejects `..`, control chars, root (`/`), kernel prefixes (`/proc`, `/sys`, `/dev`, `/etc`)
      "access": "rw", // "ro" (default) | "rw"
    },
  },
}
```

Parsed by `getMcpServerWorkspaceMount` (`@appstrate/core/mcp-server`); validation runs in the integration manifest's `superRefine`, when the manifest is written or imported, so a malformed mount is rejected before publish.

Validation rules: `mount` must be a non-empty string when present (a non-string is rejected, not silently coerced to the default), an absolute POSIX path, free of `..` traversal segments and control chars, and neither root (`/`) nor a kernel-managed prefix. `access` defaults to `"ro"` (least-privilege).

Note the `ro`/`rw` mode is kernel-enforced only on the docker adapter (the `:ro` bind flag); on the process adapter (Firecracker guest) it is advisory: a server needing hard write-denial must run in docker mode.

End-to-end topology:

```
Platform launcher
  ├─ if any installed local integration opts in:
  │     └─ docker: create named volume `appstrate-ws-<runId>` (label `appstrate.managed=true`)
  ├─ describe it as a `SidecarWorkspace` (the volume and its holder, or a local directory; `@appstrate/core/sidecar-types`)
  └─ propagate as `SIDECAR_WORKSPACE_JSON` env into sidecar, which does not start when it cannot read it

Sidecar (integrations-boot)
  ├─ serve the volume to the platform through the workspace gateway (`/workspace/*`, `workspace-gateway.ts`)
  ├─ for each opted-in local-integration runner: bind `-v <vol>:<manifest.mount>[:ro]`
  │     + set `APPSTRATE_WORKSPACE=<manifest.mount>` for runtime convenience
  │     (process adapter, Firecracker guest: `APPSTRATE_WORKSPACE=<dir>` + the wrapper's
  │     `--workspace`, which grants group `workspace` 1003; a runner that did not opt in
  │     has no supplementary group and cannot reach /workspace)
  └─ MCP Roots: advertise `capabilities.roots.listChanged: false` to the runner; on
        `roots/list` return `[{ uri: "file://<mount>", name: "workspace", _meta: { ... access ... } }]`
```

**MCP Roots contract** (`sandbox/sidecar/integrations-boot.ts`): the sidecar IS the MCP Roots provider for spawned runners. `listChanged: false` because the root is fixed for the run lifetime — there's no UI surface to add/remove roots mid-run. Reference compatible servers: the modelcontextprotocol `filesystem` server and the cyanheads `git-mcp-server` both consume roots via this exact protocol.

**UID 1001 invariant** (cross-cuts security + workspace writes): every runner image (`sandbox/runners/*`) ships as UID 1001 / GID 1001, the owner of the workspace volume (tmpfs mount options, or a chown init step with a marker file when `WORKSPACE_TMPFS_SIZE_MB=0`).

Adding a new runner image MUST keep this alignment or workspace writes silently fail with `Permission denied`. The github-git MCP server additionally prepends `-c safe.directory='*'` to every `git` invocation because git refuses to operate on a working tree whose uid differs from the EUID, even when the uid is correct — a defensive belt against ownership drift across image rebuilds.

**Cleanup**: `cleanupOrphanedVolumes()` mirrors the network reaper — runs at platform boot, removes any `appstrate-ws-*` volume whose corresponding run has terminated. Sidecar shutdown does NOT explicitly remove the volume (the platform owns the lifecycle), only the runner containers. Boundary creation (`createRunBoundary`, `services/orchestrator/docker-run-resources.ts`) races the network + volume create via `Promise.allSettled` and tears down whichever side succeeded if the other rejects, so a partial create never orphans a resource ahead of the boot reaper.

**git ref/branch injection guard** (github-git server, `assertSafeRefArg`): every agent-supplied value that lands in a positional `git` argument (`clone.ref`, `checkout_branch.branch`/`base`, `push.branch`) is screened before the spawn. git treats a leading `-`/`+` as an option/force-refspec and `:` as a refspec separator, so an unguarded value (`ref: "-f"` → `git checkout -f` discards the working tree; `branch: ":main"` → `git push origin :main` deletes the remote branch) would reach git as a flag/refspec rather than a ref.

Tools spawn git via an argv array (no shell), so this is purely git's own option/refspec parsing — not shell injection — but the blast radius (working-tree data loss, remote branch deletion) is real, hence reject-not-sanitise. Workspace-relative paths are independently floored by `resolveInWorkspace` (strip leading slash, reject `..`, re-assert the resolved path stays under the workspace root).

## AFPS Integrations — what the agent sees (`INTEGRATION.md`)

An integration is a member of the agent's run bundle, at the version the run froze in `runs.resolved_integration_versions` (`assembleAgentBundle` in `services/bundle-assembly.ts`, shared with the agent export); an integration absent from the freeze is skipped, never resolved again by the bundle. No member is written to a workspace: the agent reads its `INTEGRATION.md` with `read_resource` by URI (`integration://<packageId>/INTEGRATION.md`, served from the frozen bundle by `readBundleResource`, `@appstrate/afps-runtime/bundle`).

The prompt does not inline `INTEGRATION.md`: `renderPlatformPrompt` emits a `### Integrations` catalog, `<available_integrations>`, one entry per root-declared integration spawned for the run (name, manifest `description`, and the URI of its `INTEGRATION.md` as `<location>` when the version ships one), and tells the agent to read it with `read_resource` before its first call to the integration's tools. The tools themselves still arrive through MCP `tools/list`.

`appstrate run` builds the same catalog from the bundle, restricted to the integrations it wired tools for, and registers the same `read_resource` over the bundle's docs. The others are listed as unavailable: those it never serves, or whose `api_call` it lacks under `--integrations none` (`unsupportedIntegrations`, `apps/cli/src/commands/run/required-integrations.ts`), and those that did not start. One whose `api_call` it wired and whose server it does not reach stays in the catalog, its entry saying that the other tools are missing (`withoutServerTools`).

## AFPS Integrations — connection model

At launch the platform picks, per integration, the **set** of connections the run uses. This section says how.

The connect lifecycle for integrations is **agent-driven** (not integration-driven), because OAuth scopes are inferred per-agent from `tools[]` selection.

The integration detail page (`/o/:org/s/:space/integrations/:scope/:name`) is **admin-leaning**: activate/deactivate through the platform's one pair of doors (`POST /api/spaces/{id}/packages` and `DELETE /api/spaces/{id}/packages/{scope}/{name}`, the same pair every package type uses — `docs/architecture/RBAC_PERMISSIONS_SPEC.md` §6.10), non-destructive twice over since a deactivation sets `enabled = false` and leaves the `space_packages` row with its settings, while FK'd connections survive either way; OAuth client (`integration_oauth_clients`) registration, and read-only auth declarations + connection list.

It does NOT surface user-facing connect/disconnect.

User-facing connect lives on agent surfaces (`AgentConnectionsSection` + `MissingConnectionsModal` on the run-kickoff 409). Both render `<InlineConnectButton>` from `components/integration-connect/`, which picks OAuth popup vs api_key/basic/custom fields modal based on `auth.type` and forwards the agent's per-tool scope inference (`tools_policy.{name}.required_scopes`) to the kickoff, so a new connection asks for the minimum required. Reconnecting a dead connection keeps its own scopes; widening one is a separate, confirmed upgrade.

Both surfaces write the member's pin for the agent: a pick, or a connection created there, which joins the set the agent binds; a connection created from the integration page binds nothing.

**Connecting reads the published version**: the connect flows (OAuth kickoff and callback, hosted form, fields, login), the auths a space is shown as connectable (`GET /api/integrations/{id}`) and the registration of the OAuth clients those connects use all read one manifest, `readIntegrationManifestForConnect` (`services/integration-service.ts`): the `latest` published version (a system package's own), and the draft only while nothing is published.

A draft changes with no version minted, so the endpoints an authorization code, a PKCE verifier and the client secret are sent to never come from it once a version exists; an auth the draft adds is connectable once a version declares it. When versions exist but `latest` resolves to none or does not parse, connecting answers 404 and names the cause.

Two readers stay on the manifest a RUN resolved, the draft included when the run opted into it with `dependency_overrides` (which takes write authority on the integration): token refresh inside the run, and the connect link a refused launch offers.

### How many connections a run binds

**Multi-connection model**: a multi-auth manifest (e.g. GitHub MCP declaring `oauth` + `pat`) lets an actor hold N connections at once across any mix of declared auths. `saveIntegrationConnection` (`apps/api/src/services/integration-connections.ts`) deliberately has **no** single-auth gate — it just inserts. The runtime binds a **SET** of them per integration per run — 0..`MAX_CONNECTIONS_PER_INTEGRATION` (20, `@appstrate/core/integration`), 1..20 for an integration the agent marks `required` — through one formula, `floor ∪ selection` (`integration-connection-resolver.ts`), split on governance.

**Governed** — an admin pin, else an org default with `enforce` — the governing set is a floor, bound whole, and the selection can only add to it (below); the cascade does not choose.

**Ungoverned** there is no floor, and the selection is a cascade, highest precedence first: launch override → member pin → org default soft → actor fallback.

### Layers and empty sets

**A layer is absent or holds a set**: no row, no key or `null` is absent and the cascade moves on; ungoverned, the first layer holding a set wins, and every member of the winning set must pass `checkHealth` (governed, every member of the floor and of each addition).

`[]` is a set — "use none" — so, outside governance, it wins and stops the cascade (an admin pin of `[]` is a pin to none and is always closed): the integration starts with no connection (the snapshot records `"<id>": []`, which the spawn resolver drops as `unbound` whatever the tool selection) and the launch answers an `integration_unbound` warning whose `source` names the layer that chose it — with no `auth_key` or `required_scopes`, so no connect link is minted for a deliberate choice; `integration_unbound` is the one warning code with no error twin.

An integration the agent marks `required` fails instead with `409 required_integration_unbound`, carrying the same `source`.

A write may store `[]` on an admin pin, a member pin and a run or schedule `connection_overrides`, and checks none of them against `required`: the resolver judges the set against the version that runs, and the readiness verdict does the same. A launch override `[]` for an integration the launched manifest marks `required` is `required_integration_unbound` wherever nothing imposes a set — a `409 missing_integration_connection` item at a launch (`source: run_override`) and at an enabled schedule's write (`source: schedule_override`), a `400` item on `integrations.<id>` from the inline `/validate` door — and under an admin pin or an enforced org default it means no addition and is accepted, the floor binding whole.

What the write itself refuses is a key the manifest does not declare: `400 validation_failed` with an `errors[]` item `{ field: "connection_overrides.<id>", code: "undeclared_connection_override" }` (the tuple `OVERRIDE_REFUSAL_CODES` holds it, with `undeclared_dependency_override` for a `dependency_overrides` key). Org defaults stay 1..20, and only an explicit write produces `[]`: a connection deletion that empties a set removes it (see below).

The launch override is ONE layer fed by whichever launched the run — the run body's `connection_overrides` or the firing schedule's (a scheduled fire carries no run override) — and the bound set records which in its `source` (`run_override` / `schedule_override`) for the audit trail in `runs.resolved_connections`. The run keeps the override itself in `runs.connection_overrides`, whichever launched it: the run launched to answer its question holds to it, `[]` included, whatever the schedule says by then. A message of the chat does not ([CHAT.md](CHAT.md#replying-to-a-run)).

### Governed: the floor and additions

**Under an admin pin or an enforced org default, the governing set is a floor**: always bound, whole, in the pin's order, and nothing narrows it — an override naming only floor ids, or `[]`, is a no-op (`[]` there means "no addition", never "no connection"). What a run binds is `floor ∪ selection`, deduplicated, the floor first, and the selection is `launch override ?? member pin (only when the admin pin opens additions) ?? nothing`: no soft org default and no actor fallback contributes.

The selection's ceiling is the governing set itself when the admin pin keeps additions closed (and always under an enforced org default, which is never open), and every connection the actor can use in the space when the pin opens them (`allow_additional_connections`, `additionsOpen` in `integration-connection-resolver.ts`, which also holds when no enforced org default exists for the integration).

An override naming a connection outside a closed ceiling is refused with `override_outranked` (an item of the `409 missing_integration_connection`, at kickoff and at an enabled schedule's write), never silently outranked.

Each bound connection carries its own `source` in the snapshot: `admin_pin` / `org_default_enforced` for the floor, `run_override` / `schedule_override` / `member_pin` for an addition. A union above `MAX_CONNECTIONS_PER_INTEGRATION` is refused with `connection_set_too_large` (`source` the selection's, the union as the bound ids), never truncated; a floor row or an addition that is unavailable or needs reconnecting fails with the error of its own layer, never dropped.

Every explicit layer (all but the fallback) whose set names a connection the actor can no longer reach fails the run — `pinned_connection_unavailable` for a pin or an org default (`source` `org_default_enforced` or `org_default`), `override_connection_unavailable` for a launch override, whether that set is the whole selection or one addition to an imposed floor — and never binds the reachable rest nor falls through to the fallback: the soft default binds whole or fails like the enforced one, the two differing only by position (a launch override or a member pin beats the soft one).

Since the fallback never binds a shared connection, a soft default is the one way to route members onto a shared account without a pick of their own, which is why it cannot degrade silently.

### The fallback: the actor's own connection

Only the fallback binds without an explicit pick, so it binds only what is unambiguously the actor's: among the accessible connections on an auth serving the selection, **exactly one OWN** (`user_id`, or `end_user_id` for an end-user) binds, dead or not — a dead one reports `needs_reconnection` on that row. Several own connections are a `409 must_choose_connection` (a dead one counts, so an expiry never silently switches the run to the other account) — ambiguity is not absence, `required` or not.

Where a connection was made, its account and its scopes choose nothing: the scopes order the item's `candidate_connections`, least privilege first — by fit, then the agent's missing scopes, then the scopes granted beyond the agent's and the auth's `required_scopes` (catalog scopes, `implies` expanded), then the defaults' missing scopes, then breadth, then health (`rankByLeastPrivilege`), oldest first on a tie: the order readiness lists its `candidates` in. A credential-proxy call asks the same way.

### Absence: warnings and errors

Nothing own to bind is absence, and absence of a non-required integration does not block: the run starts without it (`"<id>": []`) and the launch answers a `warnings[]` item carrying the code and fields the same state raises as a 409 item on a `required` integration — only the message's tail differs, so severity is the array, never the code:

- `not_connected` with `auth_key` and `required_scopes` when nothing serving is accessible,
- `must_choose_connection` with `candidate_connections` when only other members' shared connections are,
- `auth_key_mismatch` with `required_auth_key` and `available_auth_keys` when only connections on another auth exist.

The item also carries a `connect_url` on an `oauth2` `not_connected` target where the caller asked for connect offers (a single-use link, never stored with an idempotent response — the `201` or the `409` — so a replay carries none).

The codes are the core tuples `CONNECTION_RESOLUTION_WARNING_CODES` and `CONNECTION_RESOLUTION_ERROR_CODES`, typed as OpenAPI enums (`ConnectionResolutionWarning`, and `ConnectionResolutionItem` in `MissingIntegrationConnectionProblem`), so a client renders from the code and never re-derives the cause from which fields are present. The run keeps each warning's integration, code and `source` on `runs.integrations_unbound` — served as the run's `integrations_unbound` and on the `run.started` event as `integrationsUnbound`, since a schedule fire returns its warnings to no one.

For a `required` integration the same absence is a 409: `not_connected`, `auth_key_mismatch`, or `must_choose_connection` over the shared candidates.

An integration switched off in the space is not resolved at all: a non-required one starts the run without it (`"<id>": []`, recorded in the run's `integrations_unbound`) and the launch answers an `integration_not_active` warning, a `required` one is the `409 integration_not_active`. The inert skip comes first, so a switched-off non-required integration the run would not start anyway yields neither. A missing or invalid integration package fails the run whether `required` or not.

Whatever the case, **a connection shared by another member is never resolved implicitly**, for a member or an end-user alike; it is used through an explicit pick (admin or member pin, org default, run or schedule override). That also means the fallback **never auto-binds N** — a fan-out is always a human's act.

### Schedules choose when they are written

A scheduled fire has nobody to ask, so the choice is made when the schedule is
written. Creating or updating a schedule that is (or stays) enabled resolves the
connections of its actor, for the definition it fires and with its frozen
`connection_overrides`. It is refused with `409 missing_integration_connection`,
carrying only these items, when the resolution would fail on the schedule's own
choice (`assertScheduleConnectionsChosen`, `services/schedule-connections.ts`):

| Code                              | The schedule's choice                                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `must_choose_connection`          | Several candidates and no layer names a set. Also answered for the actor's ONE own connection (below).                                                             |
| `override_connection_unavailable` | The overrides name a connection the actor cannot reach (deleted, unshared, another identity's).                                                                    |
| `override_outranked`              | They name a connection outside an imposed set that allows no additions.                                                                                            |
| `required_integration_unbound`    | They set `[]` on a `required` integration nothing imposes a set on.                                                                                                |
| `connection_set_too_large`        | Their additions take an imposed set past the cap.                                                                                                                  |
| `auth_serves_no_selected_tool`    | The schedule's OWN overrides bind a connection on an auth serving none of the selected tools. Bound by a pin or a default, it is the pin's to fix and is accepted. |

The write resolves with `noFallback`: a default taken at the write is a choice
opened by the actor's next connection, so a pin, an org default or
`connection_overrides` names every set a fire binds. The fire itself resolves
like any run, so a schedule written while its actor held no connection binds the
one they connect afterwards by default, until its next enabled write.

`must_choose_connection` is never answered to a caller writing for another
member: that write does not depend on what the member holds, so it does not tell
it. The write is accepted and a fire binds the actor's one connection by
fallback. A fire meeting several disables the schedule as below
(`disabled_reason: connection_choice_invalid` and the failed run, which whoever
reads the schedule and its runs sees: the first fire tells what the write does
not).

Every other verdict is accepted — it is repaired without editing the schedule, and a fire it still blocks records a failed run and leaves the schedule armed — and a non-required integration a fire would start without comes back in the success body's `warnings`.

Every fire judges the choice on its own resolution, through the one predicate the write uses (`isScheduleOwned`): a fire whose refusal carries any of the verdicts that predicate names (the write refuses them too, except an open `must_choose_connection` in a write for another member) — a set left to choose once its actor holds a second connection, a pick deleted or unshared since, an admin pin or enforced org default that now closes a connection the schedule's set names (`override_outranked`) — disables the schedule (`disabled_reason` `connection_choice_invalid`, `disableScheduleAtFire`, `services/scheduler.ts`), removes its job and records one failed run naming those verdicts.

The schedule then stays disabled until it is re-enabled, through the schedule write (for a schedule run as another member, once that member pins a connection of their own or a writer names a shared one), even when the cause is reverted elsewhere (the connection shared again, the pin removed, the extra connection deleted).

The disable, like the one for an actor who lost access, is a compare-and-set on the row the fire read (`updated_at`, and still enabled): a schedule written while its fire ran — repaired, pruned by a connection delete, paused — is left as that write stored it, the fire records a failed run without disabling, and the next tick judges the new row.

A schedule whose actor is not its writer resolves with the actor's reach, but the writer sees and binds only what both reach: a connection id the write newly names in `connection_overrides` must be one shared in the space (else `override_connection_unavailable`, one answer whatever the id, so it cannot probe for private rows), ids already on the row for the same actor are not re-judged (changing the actor resets them) — an item about one of those that is not shared, the actor's own private row, carries a generic message naming no label or account, and keeps its `connection_id` only because the schedule's set already names it (`withUnsharedRowsMasked`, `services/schedule-connections.ts`).

Such a write answers `warnings: null`: what the actor's fires will start without is not the writer's to fix, and a warning would tell them whether the actor holds a private connection.

Naming another member as the actor at all, and any later write to a schedule running as one (a `PATCH` of any field, enabling and disabling included, or a `DELETE`), is an org owner/admin act (`403` otherwise, `mayGovernScheduleActor`, `routes/schedules.ts`; the RBAC spec owns the rule, and its end-user half).

A `PATCH` is a compare-and-set on the row every one of these checks read: `updateSchedule` (`services/scheduler.ts`) writes only while the row's `updated_at` is still the one the patch read, and answers `409 schedule_modified_concurrently`, writing nothing, when the schedule was written in between by one of these:

- another patch (`updateSchedule`);
- a delete of a connection its overrides name (`forgetDeletedConnection`), or an unshare of one its actor does not own (`disableForeignSchedules`);
- the removal of the pin or default that alone named one of its sets (`disableSchedulesLeftUnnamedByLayers`);
- a fire disabling it, for an actor who lost access or for a connection choice its resolution refuses (`disableScheduleAtFire`);
- its actor's removal from the organization (`removeMemberInTx`, `services/organizations.ts`);
- a lock on one of its input fields (`dropLockedFieldsFromSchedules`).

A fire's own `last_run_at` / `next_run_at` bookkeeping leaves the stamp alone. A held row lock is not an option there, since the readiness checks read through `db` and would deadlock PGlite's single connection.

A fire reads the same row: the repeatable queue job carries only `{ scheduleId }`, so no job can replay an actor or `connection_overrides` the row no longer holds, and a deleted or disabled schedule's fire is skipped and its job removed (`triggerScheduledRun`, `services/scheduler.ts`).

An actor who could never fire the schedule (no `agents:run` in the space, or an end-user absent from it — the check every fire repeats, `assertScheduleActorValid`, `services/scheduler.ts`) is refused before any resolution with `400` on `actor`, when the schedule is created or updated while it is (or stays) enabled.

The schedule form lists every refusal at form level, integration by integration, even where no picker row renders; when the schedule runs as another member, the create form included, it offers only the connections shared in the space — every write for another member, armed or not, may name only shared connections (`assertScheduleOverridesReachable`); for an end-user actor, whose connections the organization's application manages, it offers the end-user's own.

Its `candidate_connections` list every serving accessible row, own and shared, live and dead, each with `owned_by_actor` and `needs_reconnection` — the list the picker shows, in its order.

### Labels

The label is the address the sidecar's `connection` argument carries, which is why `integration_connections.label` is `NOT NULL` and unique per owner — `(org, scope, integration, owner)`, compared verbatim, enforced by the unique index `idx_integration_conn_owner_label`: an insert suffixes a taken label ` (2)`, ` (3)`, … under the per-owner advisory lock (`lockLabelKeys`), cutting the base so the whole stays within the 80-character cap (`CONNECTION_LABEL_MAX`, `lib/connection-label.ts`), and a rename to a taken one is `409 connection_label_taken`. Two owners' rows may share a label, so the resolver suffixes duplicates within a bound set in set order (`bindSet`), and the kickoff snapshot and the sidecar read the same names.

### Writing pins and defaults

**A write replaces the whole set** in one upsert — pins and org defaults take the full set on `PUT` and `DELETE` clears it, there is no unitary add/remove, and it is the WRITE (pins, org defaults, `connection_overrides`) that enforces the cap, never the resolver.

The `DELETE` of a member pin, an admin pin or an org default also disables, in its transaction, every enabled schedule whose fired version uses the integration (declared, not inert) and whose set nothing names afterwards — no `connection_overrides` key, admin pin, pin of its actor or org default — however many connections its actor holds, with `disabled_reason` `connection_set_unnamed` (`removeNamingLayer`, `services/schedules-named-by-layer.ts`) — the purge of a closed admin pin's member pins runs inside that removal, so a schedule that relied on one of them is disabled with the rest: which versions use the integration is read before the transaction and every layer fact inside it, once the candidates are locked, so two removals racing cannot each spare the schedule.

**Removing a floor never changes what a stored selection means**: under a floor a set strictly narrowing it — only floor ids, fewer than it holds, `[]` included — adds nothing, while ungoverned it binds just those ids, or none; a set naming the whole floor, in any order, binds the same either way.

So deleting an admin pin (open or closed) or an enforced org default, and writing that default back with `enforce: false`, also disable (`connection_set_unnamed`, in the same transaction) every enabled schedule the floor governed — the pin's agent, or every agent of the space no admin pin governs — that nothing governs afterwards and whose `connection_overrides` set for the integration strictly narrows the removed floor (`withinFloor`: a subset, compared case-insensitively and deduplicated, with fewer ids than the floor — never true of an empty floor; `disableSchedulesSelectingWithin`, `services/schedules-named-by-layer.ts`); the un-enforcing `PUT` reads its candidates before its transaction, as a removal does.

Deleting an open admin pin also deletes the member pins strictly narrowing its floor, through the same `withinFloor`.

Re-enabling goes through the schedule write rule above; a schedule whose fired version does not resolve is not judged, and a `PUT`, which replaces the set, disables nothing.

A pin or an org default is ONE row per key holding `connection_ids uuid[]` (`CHECK` 0..20 on a pin, 1..20 on an org default; GIN index for the reverse lookup the unshare guard uses).

An admin pin also carries `allow_additional_connections` (default `false`; the `PUT` replaces it, an absent field being `false`), under two `CHECK`s: a member pin is never open, and an open pin imposes at least one connection (`true` with `connection_ids: []` is `400`). An open admin pin and an enforced org default exclude each other on one (space, integration), the more restrictive winning: opening a pin while an enforced default exists, or enforcing a default while an open pin exists, is `409 connection_additions_conflict`, and at resolution an enforced default closes the additions.

**A member pin never survives under a closed admin pin**: every admin pin write or delete where the pin IS closed (written closed) or WAS closed (the row it replaces or deletes) deletes the member pins of the same (space, agent, integration) in its transaction (`purgeMemberPins`, `services/integration-pins-service.ts`) — masked by the closed floor, none comes back unasked, as an addition or as an ungoverned selection.

Only where they were live before and stay live after are they kept: none → open, open → open, and deleting an open pin (its additions become each member's ungoverned selection; a member pin strictly narrowing the floor is deleted, see above) — unless the space enforces a default for the integration: it governs the agent once the pin is gone and masks every member pin, so that delete deletes them all. The `integration.pin.upserted` / `integration.pin.deleted` audit records each cleared pin in its `after` payload (`memberPinsCleared: [{ userId, connectionIds }]`).

**A member pin is written only where it binds**: its `PUT` takes the governance lock (`lockIntegrationGovernance`), reads the admin pin and the enforced org default in its transaction, and is refused with `409 connection_additions_blocked` under a governance that admits no addition (a closed admin pin, an enforced default, or an open pin under one: `!additionsOpen`), or with `409 connection_set_too_large` under an open pin when the floor plus the selection exceeds the cap; nothing is stored either way, and its `DELETE` is always allowed (`assertMemberPinBinds`, `services/integration-pins-service.ts`). A selection keeps the ids its writer named, floor ids included: the dashboard writes the additions only.

**An enforced org default follows the closed admin pin's rule**, for every agent of the space (a closed admin pin left no member pin, and the enforced default closes an open one): every org default write or delete where the default IS enforced (after) or WAS enforced (before) deletes every member pin of its (space, integration) in its transaction (`purgeMemberPins` with no agent, called by `services/space-integration-defaults-service.ts`); deleting an enforced default purges them inside `removeNamingLayer`'s removal, so a schedule left unnamed by them is disabled (`connection_set_unnamed`) with the default's other unnamed schedules.

The `integration.org_default.upserted` / `integration.org_default.deleted` audit records each (`memberPinsCleared: [{ userId, agentPackageId, connectionIds }]`). Every governance writer — admin pin upsert and delete, org default upsert and delete, member pin upsert — takes `lockIntegrationGovernance` first in its transaction.

### Deleting, unsharing and losing access

Postgres has no foreign key on array elements, so deleting or unsharing a connection an admin pin or an org default — enforced **or soft** — names is refused (`409 connection_pinned`, `assertConnectionsUnpinned`): each binds whole for every member of the space, so removing one member would fail everyone's runs at once, and they are the references an admin can clear and a run cannot route around.

Every pin or org-default upsert validates its targets first (`validatePinTargets`, `services/integration-pins-service.ts`: a target unknown, not reaching the space (`connectionInSpace`, `services/connection-reach.ts`), of another integration, not shared into the space for an admin pin or an org default, or neither the caller's own nor shared for a member pin, is one `404` whatever the reason, so a pin write cannot probe for a colleague's private connection id).

The two are not serialized: an upsert racing an unshare or delete can commit a set naming a connection that is no longer reachable, which the resolver reports as `pinned_connection_unavailable` — the same state an access loss leaves. A schedule write is not serialized against them either: one that arms a schedule naming a connection, judged while it was reachable, can commit after its unshare or delete disabled the others and leave that schedule armed until its next fire, which is refused with `override_connection_unavailable` and disables it (`connection_choice_invalid`).

Losing access is the one unshare that guard does not stop: when an owner loses access to a space, their connections' shares into that space are withdrawn in the same transaction, shares elsewhere kept as the access change (`unshareConnectionsOfOwnersWithoutAccess`, `services/space-members.ts`), and a pin or default still naming one then fails with `pinned_connection_unavailable`. That unshare, like removing a share row into a space (`DELETE …/shares/{spaceId}`, by the owner or an `integrations:configure` holder in that space), disables in the same transaction every other actor's enabled schedule of that space naming the connection (`disabled_reason` `connection_unshared`, `disableForeignSchedules`, `services/schedules-naming-connection.ts`), its overrides kept; the owner's own schedules stay as they are.

Every explicit writer locking several schedules locks them in id order in one statement, since one transaction's own schedule is another's foreign one; a cascade delete (an agent, a space, an end user) locks them in the order it walks them, so a deadlock with one stays possible, and Postgres detects it and aborts one side. Deleting an end user (`deleteEndUser`), whose connections go by cascade, disables nothing: an end user's connection cannot be shared, so no other actor's schedule names one.

Only a member shares a connection: an end user's serves that end user's runs, so it never enters an admin pin or an org default and its deletion with its end user (the `end_user_id` cascade) strands no id in either — sharing one is `409 end_user_connection_not_shareable`, enforced by `assertConnectionShareable`, the only write path into `integration_connection_shares`.

Nor can a share slip past the access-loss unshare: adding share targets goes through one gate, `assertConnectionShareable` (`services/space-members.ts`), which refuses an end user's connection, then locks the owner's `org_members` row and each target space row and re-checks, in the sharing transaction, that the owner still reaches each target (`409 connection_owner_without_access`); a space member removal share-locks the space row and an org role change the spaces where the member shares a connection (`lockSpacesOfSharedConnections`) before reading access, and closing a space updates that row — so a share, a close, a removal and a demotion serialize, and whichever commits second sees the others.

A member pin never blocks (only its owner can clear it, so blocking would lock a colleague's credential behind someone else's preference): it keeps the id, and a member that becomes unreachable stays in the set, so the run fails loudly (`pinned_connection_unavailable`) instead of the set shrinking to its survivors, until someone re-picks.

The one exception is the deletion of the connection itself — by its owner, or by an admin deleting the custom OAuth client that minted it (`deleteIntegrationOAuthClient`), both through `forgetDeletedConnection`: in the same transaction it removes the id from the owner's own member pins **and their own schedules' `connection_overrides`**

- A pin it empties is dropped (the cascade falls back, and the owner's enabled schedules whose fired version uses the integration and whose set nothing else names are disabled by the removal rule above, with the reason `connection_deleted`).
- A schedule override it empties drops that integration key AND disables the schedule (`enabled = false`, `next_run_at` cleared) — an unattended run must never silently fall back to another account, or to a choice left open; its owner re-picks and re-enables it. An emptied map is stored `NULL`.

The route then removes the queue jobs of the schedules it disabled, after the commit (`removeScheduleJobs`) — a kept one needs nothing more, its next fire reading the pruned row

`GET /api/me/connections/{id}/delete-impact` lists these rewrites beforehand, serialized from the same plan the delete applies (`planConnectionForget`); empty for an id that is not a UUID, unknown or not the caller's; a bound credential sees its org (and space) only — empty outside it, and inside it only the owner's schedules of that org (and space), though the delete also rewrites the owner's schedules elsewhere; a pinned connection is still listed, its delete answering `409 connection_pinned`; each pin entry's `schedules_disabled_count` counts the caller's schedules the delete disables by dropping that pin; each schedule entry's `disables` says whether the delete disables the schedule — enabled, and one of its sets empties — and the delete dialog announces those schedules.

Other members' pins keep the id; another actor's enabled schedule naming it is disabled (`connection_deleted`) with its overrides kept — never refused, never shrunk to the survivors, so re-enabling it makes that actor choose again. The preview counts those (`other_schedules_disabled_count`, within a bound credential's org and space) and never lists them: they are not the caller's, so the dialog says how many, naming none.

### Auths that serve no selected tool

A member of an explicit set whose auth exposes none of the agent's selected tools (auth-scoped `api_call` tools, `authKeysServingSelection`; an empty serving set means no constraint) is refused too, `409 auth_serves_no_selected_tool`, always naming that member in `connection_id`. The fallback never picks one: with no accessible connection on a serving auth it reports `not_connected` — an error for a `required` integration, a warning otherwise — its `auth_key` the dep's own, else the lone serving auth of any type, else the lone serving `oauth2` one, and absent when that leaves a choice.

The agent's own `auth_key` (AFPS §4.1) naming a declared auth that serves none of its selected tools is not a connection problem and is answered before any of this — before the `auth_key` candidate filter, pins, overrides or the fallback look at a connection: `409 auth_key_serves_no_selected_tool` with `required_auth_key` and no `connection_id`, no connect offer, and the run-kickoff modal and the agent page's picker offer neither a pick nor a connect. Publish and import refuse the same configuration up front (`400`, field `integrations_configuration.<id>.auth_key`); a draft save does not, since the editor sets the auth and the tools one at a time; an inline run gets the resolver's 409.

### Broader connections

An integration can refuse a connection that grants more scopes than the agent
asks (`refuse_broader_connections`, off by default, set per space or for the
whole organization; a space cannot lift the organization's). A run that would
bind one answers `409 missing_integration_connection` with an `excess_scopes`
item, required integration or not. Only the scopes of the auth's catalog are
compared, and calls outside a run are not judged. User-facing rules:
[OAuth clients](../site/integrations/oauth-clients.mdx#restrict-who-can-connect).

### What the run does with the set

Downstream, the platform emits one `IntegrationSpawnSpec` per bound connection (same `integrationId`, same `namespace`, the same tool selection except that the `connect.tool` login tool of the connection's own auth, when it has one, is withheld from the agent, and only the `api_call` tools of that connection's auth;

`spec.connection = { id, label, accountId }` is carried on every spec spawned from a bound connection, a single connection included, its `label` and `accountId` read from the kickoff snapshot, `accountId` the row's `account_id` with the placeholder `default` mapped to `null` — absent in exactly one case, a **connect run**, whose whole purpose is to create the row that does not exist yet), so one runner holds exactly one credential and the live-credentials route is keyed by a run-bound `?connection_id=`.

The platform credential proxy (`/api/credential-proxy/proxy`) is the one door to these connections from outside the sandbox. A remote runner's `api_call` names its run (`X-Run-Id`), requires `credential-proxy:call` and reaches that run's snapshot, every layer already applied; a call that names no run reaches, with `credential-proxy:call-own` alone, the caller's own connections only and none of the layers applies to it; with `credential-proxy:call`, the connections usable in the space, the caller's own and those shared into it, through the cascade without its pin layers. Both paths, their refusals and the call journal: "AFPS Integrations — platform credential proxy (`/api/credential-proxy/*`)" below.

A remote runner (`appstrate run`) exposes `{ns}__api_call` only for the `api_call` tools the agent's effective selection grants — the spawn resolver's rule: the agent's `tools`, else the integration's `default_tools`, `"*"` granting all and an `api_upload` pick granting its `api_call` (`buildApiCallExtensionFactory`, `@appstrate/runner-pi`, reading the integration manifest through `readIntegrationManifest`, `@appstrate/afps-runtime/resolvers`) — so it never offers a tool whose integration the run's snapshot skipped as inert, which the proxy would then refuse. Under `--report` it also withholds every integration the registration's `warnings` name — the snapshot bound it to `[]` — and tells the agent it runs without them, as the platform's prompt does.

That `api_call` takes no connection argument, so `POST /api/runs/remote` refuses up front (a `remote_binds_one_connection` item of the `409 missing_integration_connection`, `services/run-creation.ts`) a run whose snapshot binds several connections to one integration.

### The member picker and the readiness verdict

The member picker on the agent surface is where that choice is made and persisted (a member pin). Under an imposed set it shows the floor locked and, when the admin pin opens additions, edits the additions alone: the pin it writes holds additions only, never the floor.

It reads `GET /api/agents/{scope}/{name}/connection-readiness`, whose per-integration verdict is the resolver's own vocabulary:

| Field                            | Meaning                                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `source`, `error_code`           | The layer that bound the set or whose set failed, and the 409 code. Both `null` when no manifest could be loaded.                    |
| `warning`                        | The launch's own `warnings[]` item (`integration_unbound` names the `source` that chose none). `null` when bound, refused, or inert. |
| `required`                       | Whether the agent marks the integration `required`.                                                                                  |
| admin and member pin ids         | `null` for no pin, `[]` for a pin to none.                                                                                           |
| `additional_connections_allowed` | Whether members may add to an imposed set for that agent (`false` without an open admin pin and under an enforced org default).      |
| org default ids                  | `null` when there is none (an org default is never empty).                                                                           |

An integration the run starts without reads `run_blocking: false`, `error_code: null`, `resolved_connection_ids: []` and a non-null `warning` — and whose `candidates` pass the same serving-auth filter as the `must_choose_connection` 409, so the picker never offers a connection the run would refuse. Letting multiple shapes coexist matches real workflows (interactive OAuth in the UI + PAT for CI agents on the same integration).

### Renewing or replacing a connection

An owner renews a connection in place when its account is identified and the new
credential names the same account, on the same instance (`persistCredentialBundle`;
another one is `409 identity_mismatch`). Shares, pins and schedule overrides then
keep pointing at the renewed row. Automatic OAuth refresh works on that row too.

A connection with no comparable account identity (a key, a password, or a grant
that names no account) cannot be renewed in place. Its listings say why
(`reconnect_blocked_by: "unidentified_account"`) and, on the account's own list,
name a space to connect a replacement in (`replacement_space_id`). The
replacement is a new connection: the old one, its shares, pins and schedule
overrides stay as they are until someone selects the new one. The owner of an
enforced binding changes that binding.

**Admin pin in force**: every "admin pin" above is the admin pin in force in the run's space — the space's own, else, in a team space, the organization's (`org_integration_pins`). `adminPinsInForce` (`apps/api/src/services/admin-pins-in-force.ts`) substitutes it before the cascade runs, so the resolver sees one admin pin and its source stays `admin_pin`; a personal space inherits none (`docs/architecture/SPACES.md`, Connections).

**Default in force**: every "org default" above is the default in force in the run's space — the space's own, else, in a team space, the organization's (`org_integration_defaults`). `listSpaceDefaultsForResolver` (`apps/api/src/services/space-integration-defaults-service.ts`) reads it (`defaultsInForce`, `apps/api/src/services/defaults-in-force.ts`), so the resolver sees one default and its source stays `org_default`, its `enforce` deciding as for a space's; a personal space inherits none. Every other reader of the space's default (schedule governance, member and admin pin checks, connection locks and guards, the out-of-run proxy's enforced check, `GET /api/integrations/{packageId}/default`) goes through the same module.

**CI / automation pattern**: a single human who wants OAuth interactively _and_ a PAT for CI can either keep both connections on their own actor (the resolver/member-pick disambiguates), or isolate them via the headless actor model — create an end-user (`POST /api/end-users`), connect _its_ GitHub via PAT, run agents from CI via an API key with `Appstrate-User: eu_…` impersonation so the two never share a candidate set.

## AFPS Integrations — platform credential proxy (`/api/credential-proxy/*`)

`ALL /api/credential-proxy/proxy` (`apps/api/src/routes/credential-proxy.ts`) sends one HTTP request to a third-party API with a connection's credential injected server-side, for a caller that is not inside a platform sandbox: a remote runner executing a run (`appstrate run`, or any runner registered through `POST /api/runs/remote`), a script, a code agent. A run the platform executes never calls it: the process hosting its loop serves its `api_call` through the same core. Bearer only (API key or OIDC-issued JWT; a cookie session is a `403`), rate-limited per principal (`CREDENTIAL_PROXY_LIMITS`), with RFC 9209 `Proxy-Status` on every response: `received-status` marks an upstream response relayed as is, `error` the proxy's own problem document (`lib/proxy-status.ts`). A status outside 200-599 (`999`) is relayed as a 502 (`relayableStatus`): `received-status`, the call journal and the `api_call` of a run the platform executes give the one the upstream sent.

### Permissions and reach

**Two permissions; `credential-proxy:call` implies `credential-proxy:call-own`** (`withImpliedPermissions`, `@appstrate/core/permissions`). The routes guard on `call-own`, which a holder of `call` holds through its closed permission set (`services/credential-proxy/access.ts`: `authorizeProxyCall` for a run, `reachOutsideRun` outside one); a call for a run requires `call`, and what a call outside a run reaches depends on which the caller holds.

| Call                 | Requires                          | Reaches                                                                                                                                                                                          |
| -------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| with `X-Run-Id`      | `credential-proxy:call`           | the connections that run bound at kickoff, a colleague's shared one included                                                                                                                     |
| without (out of run) | `credential-proxy:call-own` alone | the caller's own connections usable in the space (`ownUsableInSpace`, `services/connection-reach.ts`), never one shared by someone else                                                          |
| without (out of run) | `credential-proxy:call`           | the connections usable in the space, the caller's own and those shared into it (`usableInSpace`), through the resolver's cascade without pins: the rows a run in the space binds for that caller |

### A call for a run

Launching runs is not enough: `agents:run` registers a remote run (`POST /api/runs/remote`) and does not open the proxy, since a run can bind a connection a colleague shared and the proxy hands back raw responses made with it. An `operator` or a `runner`, presets that hold `agents:run` without `credential-proxy:call`, therefore registers a remote run and has its `api_call`s refused `403`. So does an end-user, by their own OAuth token or by an API key acting for them (`Appstrate-User`), who holds `call-own` at most (`END_USER_ALLOWED_SCOPES`).

`X-Run-Id` must name the calling actor's own run, in this space, still in flight, and executed by the caller (`run_origin = 'remote'`, `requireCallerRun`): an unknown id or one of another space is a `404`, another actor's run or a run the platform executes a `403`, a finished run a `400`. The run is re-checked on every call and on the `401` refresh.

The call is bound to the run's snapshot, every layer of the cascade already applied: one bound connection is used, several need an `X-Connection-Id` among them (`409 must_choose_connection` without, `400 connection_not_in_run` for another id), none is a `404 credential_not_found`. The manifest read is the version the run froze (`runs.resolved_integration_versions`): the draft when the run froze it, and the `latest` published version when the run froze none for the integration.

### A call outside a run

What `selectAccessibleConnection` (`services/integration-connections.ts`) answers depends on whether the caller holds `credential-proxy:call` (`reachOutsideRun`, `services/credential-proxy/access.ts`).

With `call-own` alone, no layer of the cascade applies: neither a pin nor an org default, a soft one included, picks for the caller. An integration an ENFORCED org default governs in the space is `403 call_permission_required`, whatever is named; a named `X-Connection-Id` is used when it is one of the caller's own for that integration, and any other id (a colleague's connection, shared into the space or not, or no connection at all) is one and the same `404 credential_not_found`; with nothing named, the caller's single own connection is used, none is the same `404`, several are a `409 must_choose_connection` listing those and no one else's.

With `call`, the rows usable in the space, the caller's own and those shared into it, go through the resolver's cascade (`integration-connection-resolver.ts`) with no pin, org defaults applied and a named `X-Connection-Id` as the override: the rows a run in the space binds for that caller, whether or not the caller holds `agents:run`.

It answers in this order:

1. An ENFORCED org default binds its set. A named `X-Connection-Id` outside it is a `400 connection_not_in_org_default`, whatever it names (the membership check is the proxy's own). A named member binds that connection alone, whatever the health of the others, since the call picks one connection and binds no floor.
2. A named `X-Connection-Id` is used when it is one of those rows for that integration. Any other id (a colleague's connection not shared into the space, or no connection at all) is one and the same `404 credential_not_found`.
3. A soft org default binds its set.
4. With nothing named and no org default, the fallback binds the caller's single own connection and never a share. Several own, or none while a shared one is usable, are a `409 must_choose_connection` listing the candidates, own and shared. No candidate at all is the same `404`.

An org default's set of one is used. A set of several is a `409 must_choose_connection` listing it (an enforced default then needs an `X-Connection-Id` among it, a soft one takes any candidate). A member the caller cannot reach is a `409 pinned_connection_unavailable`, and one that needs reconnecting a `409 needs_reconnection`.

For either caller the manifest read is the `latest` published version, never the draft: an integration with no published version is a `404 credential_not_found`.
Either way, the integration must be active in the space, a connection that needs reconnecting is a `409 needs_reconnection`, and both `401`-refresh paths of `proxyCall` (`services/credential-proxy/core.ts`) name the connection the failed call used instead of selecting again, which re-checks the caller's reach.

Both permissions are space-level. Who holds each (presets, custom roles, API keys, the owner of a personal space) is stated in `docs/architecture/RBAC_PERMISSIONS_SPEC.md` §3.4, §3.6 and §7.1. A member holding neither reaches a connection through an agent run, and so does a holder of `call-own` alone for a connection another member shared or an integration under an enforced default.

### Listing what a caller can reach

**What a caller can reach out of run**: `GET /api/credential-proxy/connections` (`credential-proxy:call-own` or `credential-proxy:call`) lists what a call out of run would accept for the caller, with the rule the proxy applies: the caller's own rows for a holder of `call-own` alone; for a holder of `call`, the rows usable in the space, and under an enforced org default only its members. Per connection it gives the `integration_package_id` and `connection_id` to send, its label, `owned_by_actor` (`false` for another member's row shared into the space) and auth, `scopes_granted`, the auth's `authorized_uris`, `allow_all_uris`, and the two flags a call would still be refused on, `needs_reconnection` and `call_permission_required`.

The listing decrypts nothing (`listedAuthorizedUris`, `services/credential-proxy/integration-resolver.ts`), because it reaches a model's context through MCP: a literal `authorized_uris` entry is given as is, one templated on a connection variable (`{$variable.<name>}`) is rendered for the connection, and one templated on a credential field is returned as the manifest declares it (`{$credential.<field>}`), since rendering it could print the secret. A caller targets such an entry by writing `{{<field>}}` at that place in the target (`{{webhook_url}}` for an entry that is the field alone, `https://{{host}}/v1/items` for `https://{$credential.host}/**`); the proxy substitutes it server-side, as it does a `{{<field>}}` anywhere else in the target (a path segment, a query value), in a header, and in the body when substitution is on.

### Listing the tools

**The tools callable out of run**: `GET /api/credential-proxy/tools` (same permissions, same access rule, `listIntegrationTools` in `services/credential-proxy/integration-tools.ts`) lists them, named as they are called. The connections above that the tools reach are listed once (`connections`), each tool naming its own (`connection_ids`), and so are the tools' integrations (`integrations`: `integration_package_id`, `display_name`, and the manifest's `icon` when it declares one), for a client naming and drawing them:

- `{ns}__api_call`, or `{ns}__api_call__{auth}` when several auths of the integration expose one, for each `api_call` the integration's catalog exposes (`resolveIntegrationToolCatalog`: every tool less `hidden_tools`, not `default_tools`) whose auth has a connection the caller reaches. It is reached through `/api/credential-proxy/proxy`. It selects no tool, so it carries no `missing_scopes`: its calls carry the scopes the connection holds, and the upstream refuses what they do not cover. An integration that declares no `api_call` has none of these tools; `/proxy` itself is unchanged.
- For an integration backed by a remote MCP server, its typed tools `{ns}__{tool}`: the catalog's selection (the `tools_policy` keys, or everything the server lists under `allow_undeclared_tools`), less `hidden_tools` and the connect tool, described by the server's `tools/list` (`listRemoteTools`, `services/credential-proxy/remote-tools.ts`).

  The listing is read through the proxy (`proxiedMcpOperation`, `services/credential-proxy/mcp-over-proxy.ts`) with the connection the selection picks (a named `connection_id`, else the cascade above; under `must_choose_connection`, the first of the caller's OWN connections the proxy accepts: a connection another member shared serves only when named or designated by an org default, as for a call), and only then from the cache (5 minutes, keyed by connection, integration version and rendered server URL), so a cached catalog answers only a caller who reaches that connection. A server URL templated on connection variables is rendered for that connection.

  Descriptors are sanitised (`sanitiseToolDescriptor`), a declared `outputSchema` relayed as `output_schema`, the server's display name as `title` (its `title`, else `annotations.title`, each sanitised there like a parameter description: hidden Unicode and control characters stripped, 512 bytes; no other annotation is relayed); the input and output schemas share an 8192-byte budget, and a descriptor over it is never dropped but degraded in order: `output_schema` removed, then the input schema's documentation keywords (`description`, `title`, `examples`, `$comment`, `deprecated`, `readOnly`, `writeOnly`, `x-*`) stripped, then the input schema replaced by `{ type: "object" }` with the tool description prefixed by a note that the server validates the arguments (a name collision is the only reason a tool is excluded).

  The input schema loses `pattern` (restated in the `description`) and `patternProperties`: a model provider refuses the whole request over a regular expression outside the dialect it supports.

  The steps taken are listed per tool in an optional `schema_reduced` array (omitted when empty) on `GET /api/credential-proxy/tools` and in MCP `describe`; inside a run the sidecar `McpHost` logs a `tool_descriptor_reduced` warning instead.

  At most 500 tools over 20 pages and 512 KiB of descriptors are read and a name over 128 characters is dropped, an integration listing more being reported in `truncated_catalogs` with the number of tools read (`listed_tools`). The cache holds at most 128 catalogs.

  A server that cannot be listed leaves the declared names, marked `catalog_unreadable`, and so does one whose catalog is not read within the listing's overall deadline (20 s; 5 s when the listing resolves one `name`, as `call_integration_tool` does before its 45 s call, so the two stay under an MCP client's 60 s — `TIMEOUTS`, `remote-tools.ts`; or the caller's request ending first): its listing runs on under its own timeout, so the next listing finds it cached, and once that wait is over no further listing is started (a cached catalog answers, else the declared names).

  A typed tool carries `missing_scopes`, per connection lacking some, the scopes its `tools_policy` entry requires on that connection's auth. Reaching a server sends the connection's credential: the listing writes a call-journal row, a 401 goes through the forced refresh (which can rotate the stored OAuth tokens), and a refusal can flag the connection `needs_reconnection`, as a call does; a search that reads remote catalogs from their servers (its `kinds` lists `integration_tool`) is therefore not annotated read-only or idempotent, and `search` is not annotated destructive.

  A search whose `kinds` does not list it (an `integration` alone included) reads remote catalogs from the cache only (`catalogs=cached` on `GET /api/credential-proxy/tools`): no server is contacted, no credential sent, no call journaled, and a cold catalog leaves the declared names, marked `catalog_unreadable`. The REST listing names each integration with a cache miss in `uncached`. MCP `search` includes all those names when it has no query keywords. With keywords, it keeps names whose package ID matches or whose tools appear in the limited result set, and counts the remaining integrations in `note`.

  A failed listing is the caller's to see (`unlisted`) when it is a refusal — the proxy's own, before dispatch or after it (its 4xx: an egress refusal on a redirect hop), or the server refusing the credential —; any other failure is the server's and leaves the declared names.

  Resolving a `name` while the catalog is unread maps it through the declared names; under `allow_undeclared_tools` a name none of them gives is called only when it is an upstream name's own plain exposed name (`selfNamedUpstream`: `remoteToolName(ns, body) === name`, a body shaped like a hashed one never being plain), and any other answers, in `unlisted`, `503 tool_catalog_unavailable`: the catalog could not be read, `listing_failure` naming why when known (the proxy's problem code, or `timeout`); nothing was sent, and the call is retryable, a later listing possibly reading the catalog.

A Streamable HTTP unauthenticated integration (above; an SSE one is not listed) is listed with its typed tools, `connection_ids: []`, never in `not_ready`; its catalog cache is shared per organization, integration, version and server URL. A refusal while listing it (the egress guard's `blocked_target`, a first hop that does not resolve: `upstream_unresolvable`, as on the proxied path, the server asking for a credential: `upstream_authentication_required`) is reported in `unlisted`; a timeout or any other server fault leaves its declared names, `catalog_unreadable: true`, like any remote integration's.

The listing also returns, apart from the tools, `not_ready` and `unlisted`.

- `not_ready`: each integration active in the space that the caller has no usable connection of and that offers a tool outside a run (an `api_call` tool or a remote server's; a `local` source is reached in a run only), with the verdict of a call naming none (`proxy_connection`: `none`, `needs_reconnection`, `not_permitted`, `default_unavailable` or `unusable`, and `imposed`; the integration detail's verdict is `proxy_closed` in a space closing the proxy outside a run) and the selection's item behind it (`refusal`), whose `connect_url` `attachConnectOffers` mints under `X-Appstrate-Connect-Offers`.
- `unlisted`: each remote integration whose server the proxy refused to list (a connection, permission, `authorized_uris` or egress refusal, a first hop that does not resolve, the server refusing the connection's credential: `upstream_credential_rejected`, or an unauthenticated server asking for one: `upstream_authentication_required`), with that problem.

An integration needing a connection or a reconnection is reported once, in `not_ready`, never also in `unlisted`.

Three more lists say why a listed integration offers fewer tools than its server holds, or none: `unreachable` (the server did not answer the listing, which leaves the declared names alone; `listing_failure` carries the proxy's code or `timeout` when known, `not_cached` going to `uncached` instead), `pending_approval` (the number of tools the server lists that `offeredRemoteToolNames` withholds until the organization approves them, hidden, blocked and the platform's own tools not counted) and `unpublished` (the active integrations with no published version that resolves, which the listing judges nothing of).

`POST /api/credential-proxy/tools/call` (`callRemoteTool`) sends one `tools/call` through the proxy on the connection named by `connection_id` or, without one, the selection judged for that tool (an unauthenticated integration's server: directly, with no connection): `unknown_argument` for a key that an `input_schema` closing its properties (`additionalProperties: false`, none declared through `patternProperties`, `allOf`, `anyOf`, `oneOf` or `$ref`) does not declare and `missing_argument` for an absent required one, then `409 insufficient_scopes` (`missing_scopes`, `required_scopes`, `remedy`) for a connection lacking the scopes its `tools_policy` entry requires, `must_choose_connection` with `candidate_connections` when several qualify, all before anything is sent.

A JSON-RPC error -32602 (Invalid params) answered to the `tools/call` itself is the caller's: `422 upstream_invalid_params`; any other JSON-RPC error the server answers, -32602 to the handshake included (MCP's answer to an unsupported protocol version), and any the editor's server sync receives, is `502 upstream_mcp_error`; both carry `mcp_error: { code, message }`, the message cut at 512 characters: untrusted text.

The server's failures are typed:

- an exchange over the exchange bound (2 MiB, or the proxy's `max_response_bytes` when lower) is `502 upstream_response_too_large` (the operation fails as soon as the bound is passed, an event-stream answer included);
- a 401 or 403 of the server `502 upstream_credential_rejected` (`upstream_status`, and the proxy's `credential` verdict when its forced refresh judged the rejection; for an unauthenticated integration `502 upstream_authentication_required` with `upstream_status`, nothing flagged);
- no answer before the deadline (45 s for a call) `504 upstream_timeout`;
- any other server fault `502 bad_gateway` naming the server's origin only.

The result and each of its content blocks keep no reserved `_meta` key (`stripReservedResultMeta`: a prefix, the part before the first `/` compared in any case, that is `dev.appstrate` or has `modelcontextprotocol` or `mcp` as its first or second label — `mcp/`, `io.modelcontextprotocol/`, `dev.mcp/`, `api.modelcontextprotocol.org/`).

Every auth serves a typed tool of a remote integration (`authKeysServingSelection` restricts auths for `api_call` names only), so `auth_serves_no_selected_tool` never answers `tools/call`.

Each problem derived from the server's answer carries `Proxy-Status`: `received-status=<401|403>` on `upstream_credential_rejected`, `error=http_request_error` on `upstream_invalid_params` and `error=http_protocol_error` on `upstream_mcp_error`, each with `received-status=<status>` (the HTTP status the JSON-RPC error came in) when an answer was received, `error=http_protocol_error` with `received-status=<401|403>` on `upstream_authentication_required`, `error=http_protocol_error` on `bad_gateway`, with `received-status=<status>` when the server answered, `error=http_response_body_size` on `upstream_response_too_large`. The call journal gets one row per operation (see **Call journal**).

### Tool names

**Naming out of run vs in a run.** Out of run the namespace is the package id normalised (`normaliseMcpToolNamespace`) without the trailing `_` the 20-character cut may leave; while it equals another active integration's namespace, it takes `_` and a hash of its own package id (6 hex digits, lengthened while a clash remains), computed to a fixpoint over the space's active integrations (`integrationNamespaces`). No namespace then holds `__` or ends with `_`, so two of them never produce the same `{ns}__{tool}` name.

Within an integration a typed tool's name is a function of its upstream name alone (`remoteToolName`): `{ns}__{tool}` when that is a valid tool name (`isValidMcpToolName`: 56 characters, the body in `[A-Za-z0-9_-]`), the upstream name is not a body the platform's own tools take (`api_call`, `api_upload`, or a `…__{auth}` form of either) and it is not shaped like a hashed body (`_` and 8 hex digits at its end, or 8 hex digits alone); otherwise the body mapped onto that alphabet (`normaliseMcpToolBody`), `_` runs collapsed, cut to fit, stripped of leading and trailing `_`, and always followed by `_` and 8 hex digits of the upstream name's FNV-1a hash.

A hashed body therefore holds no `__` (it never is nor starts with a reserved form) and never equals a plain one. So the name never depends on the listing order, the connection listed with, the server's other tools, or whether it comes from the server's listing or the declared names; two upstream names exposed alike (only a hash collision can do it) are both dropped and logged, so what a name calls never depends on the set of tools read.

An `api_call` name is `{ns}__{tool}` when valid, else `{ns}__api_call__` followed by its auth part cut to fit and a hash of the tool name; every `api_call` name has a reserved body, which no typed tool's has. A name resolves to at most one tool; `call_integration_tool` refuses `ambiguous_tool` rather than guess.

In a run the platform suffixes a colliding namespace `_2`, `_3` in allocation order (`mcpNamespaceSlot`), and gives a transformed upstream name its plain normalised form when free, the hash only to a later clash (`allocateMcpToolName`, `@appstrate/core/naming`). Without a namespace collision, a tool whose upstream name is already a valid body has the same name in a run and out of one; a namespace collision or a transformed upstream name makes them differ, and a skill naming a run's tool then does not name the out-of-run one.

### Request headers

**Request headers.** The proxy never sends upstream a header of the platform's own inbound request (`isPlatformRequestHeader`, `packages/connect/src/platform-request-headers.ts`, the authority for the names) nor one of its own control headers (`services/credential-proxy/control-headers.ts`: integration, connection, target, session, body substitution, streaming and the response cap). Every other caller header goes upstream, less `Accept-Encoding` and the hop-by-hop and framing headers `fetchApiCall` drops, and the proxy sets the connection's credential over what remains. Cookies an upstream sets live in the server-side jar keyed by `X-Session-Id` and the connection, and are replayed from there; a `Set-Cookie` is never relayed to the caller.

### Call journal

**Call journal** (`connection_calls`). One row per call or MCP operation that may have reached an upstream, with or without a credential, whatever its outcome: `recordConnectionCalls` (`services/credential-proxy/call-journal.ts`) is its single writer, called by the route once the call's outcome is known; a sidecar batch is one owner query and one insert, in the batch's order.

Two sources reach it. The platform writes the calls it dispatches itself: the credential proxy (`/api/credential-proxy/*`, remote runs included) and, in a run whose loop it hosts, the `api_call` tool and remote MCP servers (`apps/api/src/services/run-loop/tool-sources/api-source.ts`, `remote-mcp-source.ts`).

A run's sidecar dispatches its runners' upstream calls and reports them in batches to `POST /internal/integration-calls` (`sandbox/sidecar/call-reporter.ts`): the MITM listener and the `tools/call` of a local MCP server no MITM listener fronts (env- or files-delivery, or no credential: one row per call, `host` NULL since its upstream requests go through a byte tunnel the sidecar cannot read; a MITM-fronted server gets the listener's per-request rows instead, never both).

There is one record per call that may have reached the upstream, from its final attempt (a 401 replayed after a refresh is one row), with the same outcome vocabulary and the host as the caller wrote it (a `{{field}}` placeholder stays a placeholder, no value crosses the wire).

The platform derives the rest from the run: organization, space, actor, API key, `auth_method` `run_token` and `run_id`, with a NULL `request_id` (the batch POST's `Request-Id` is not the call's); a record carries its own `call_id` and `called_at` (the proxy's own rows fill both too; NULL when not recorded), and `(run_id, call_id)` is unique, so a batch the sidecar sends twice is stored once (`ON CONFLICT DO NOTHING`); the public reads filter `start_date`/`end_date` on `created_at`, the recording time, and page on `id`; it attributes each record from the run's frozen snapshot alone (`resolved_connections` for a named connection, `resolved_integration_versions` otherwise), so a call made under the kickoff stays journaled when the integration is switched off or the agent changed mid-run.

Not journaled by the sidecar: the egress plane (`HTTP(S)_PROXY`, transparent egress), which serves no integration and injects no credential.

The platform takes a batch only while the run is `running`, so the sidecar sends what it still holds before the run leaves it: it flushes every 2 s and at once for a streak-ending record, one batch of up to 100 at a time, holding at most 500 records (the overflow is dropped and logged); the platform asks it to drain (`POST /calls/flush`) before it finalizes the run, and stopping the sidecar (`SIGTERM` + grace) drains it too.

For a response relayed, `outcome` is the upstream's HTTP status: a buffered body has then been read to its end, a streamed one (`X-Stream-Response: 1`) handed over. For a failure after dispatch it is the proxy's own code: `upstream_timeout` and the like, the code of a buffered body that broke off after its headers, or `session_store_unavailable` — the upstream answered but the cookies it set could not be saved to the session's jar, which the proxy answers as a `500` (not a `503`: the call took effect upstream) while withholding the response. A refusal decided before anything was sent writes none.

An MCP operation (a remote server's listing, a typed tool's call, the server sync) is several exchanges and, outside a run, one row (`proxiedMcpOperation` over the proxy, `directMcpOperation` toward an unauthenticated integration's server, outside a run or in the sync): the last exchange it dispatched that may have reached the server (the `tools/call`, the last `tools/list` page, or a refused handshake), registered with the shutdown's audit drain at its first exchange so an operation outliving its request (a shared catalog read) is waited for; a catalog served from cache makes no exchange and writes none.

A row holds who acted (`actor_type` / `actor_id`, the auth method, and the API key they acted through if any), the connection and its owner at that moment (both NULL toward an integration that binds no connection), the integration, the run the call named or whose tools issued it, and that run's conversation when it is a chat message (`chat_session_id`), the method, the target's host, the duration and the `Request-Id`.

A row of an MCP exchange also says what it was (the three are NULL on a plain HTTP call): `mcp_method`, its JSON-RPC method (`tools/call`, `tools/list`, `initialize`…), and on a `tools/call`, `tool_name`, the tool as its server names it, and `tool_error`, whether the tool failed.

One tool call is one row, in a run or outside it, however many times its client sends it: `journalToolCalls` wraps the client's `callTool` and writes the row once the call has ended, with the outcome its caller got and the time of the whole call. A tool answering `isError: true` or a JSON-RPC error is a `200` with `tool_error: true`; when no answer was read `tool_error` is NULL and `outcome` says why, even past a `200` whose event stream broke off, timed out or was too large.

A call its caller stopped (a cancelled run, a client gone) is `cancelled`. Exchanges are tied to their call through its async context, so calls in flight together on one session never mix.

In a run whose loop the platform hosts, the row of a `tools/call` or an `api_call` also names the action it was made for: `tool_call_id`, the model's tool call id as the run's transcript carries it, the same on every call of one `api_upload`. A provider may give several actions of a run the same id: the row's integration and tool then tell them apart, and the dashboard says so when they do not. The arguments and the response stay in the transcript, read with the run's own rights (`GET /api/runs/{id}/transcript?tool_call_id=`); it is NULL on any other row, a sidecar's report and a remote runner's call included. It has no foreign key: it outlives the connection, space, run and key it names.

Two reads, same rows, newest first and keyset-paginated (`services/connection-calls.ts`):

| Door                                           | Authorized by                                                                                         | Returns                                                                                   |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /api/me/connections/{connectionId}/calls` | owning the connection (capped by a delegated credential's `integrations:read` ceiling)                | every call made with that connection, whoever made it, from any space                     |
| `GET /api/integrations/calls`                  | `integrations:configure` in the request space (never an API key: the permission is not key-grantable) | every call made in that space, whatever the connection, calls with no connection included |

The space door also names what a row points at, under the reader's role in the row's space: the agent and the actor to a holder of `runs:read-all` there (who reads both on the run list), the connection's label when it is the reader's own or shared into that space. The owner door carries none of these names, and none of the filters that would reveal them: its reader sees calls made by others, from spaces they may hold no role in.

### Usage of an integration

**Usage of an integration.** Three definitions, stated once in `services/connection-calls.ts`, count its calls: a **call** is a plain HTTP call or a `tools/call` (`mcp_method` NULL or `tools/call`: never a listing nor a session opening); a call **failed** when its tool did (`tool_error`) or its `outcome` is neither a 1xx-3xx status nor `cancelled`; its **origin** is the run's agent, `inline_run`, `deleted_agent` (the run's agent or the run itself is gone), `chat` or `api`. `GET /api/integrations/calls?integration_package_id=…` lists those calls, and two reads (`services/connection-usage.ts`) sum them up:

- `GET /api/integrations/{packageId}/usage`: totals, days, callers and tools of a period, through the filter function of the list, so the two agree. `previous` is the same period moved back by whole days, so it compares the same hours of the same days; it is null when it starts before the recorded history. `calls_recorded_since` is the oldest row kept for the spaces it counts, which can be more than those of `unused-access` (`agents:read` too): each read dates its own answer.
- `GET /api/integrations/{packageId}/unused-access`: over everything the journal keeps, the active agents declaring the integration with no recorded call, and the tools the others select with none, each with the date the version judged was published (`version_created_at`): an access given yesterday has no call either. It claims a tool unused only of an agent whose recorded calls in the space all name theirs: an `api_call`, or a request of a local server behind the MITM listener (journaled per HTTP request), may have been any tool. It takes "all tools" for no selection.

  `unattributed_calls` counts the kept calls whose run was deleted: their agent is unknown, so an agent the read lists may have made them. An agent a personal space only derives from its owner's teams (RBAC spec §6.10) is not judged there but in the team space, where the access is given and withdrawn: it counts neither in `declaring_agents` nor in the two lists. It also asks `agents:read`: a tool selection is agent content.

The tools of an integration bound to the runtime (`isRuntimeBoundIntegration`: `@appstrate/platform`) run inside the platform and are never journaled. Both reads then answer `calls_recorded: false`, with empty figures and lists that claim nothing. `@appstrate/sandbox` is part of the run too, but its sidecar journals each `tools/call`.

Each of the three space reads has an organization twin (`/api/orgs/{orgId}/integrations/calls`, `/api/orgs/{orgId}/integrations/{scope}/{name}/usage`, `/api/orgs/{orgId}/integrations/{scope}/{name}/unused-access`), which spans the spaces where the caller holds the same permissions. The calls and the usage take the run lists' `spaceId` filter (`parseSpaceIdFilter`): it keeps the reached spaces it names and ignores the others.

What the journal does not do:

- **It covers calls to integrations, nothing else**: a runner's plain egress leaves no row: a request a local runner sends through the CONNECT listener or the transparent plane is not journaled, only the `tools/call` behind it.
- **The host is read on the target template, WHATWG-normalised, before substitution**: a `{{field}}` placeholder is stored as written, and no path, query string or userinfo is stored. A target carrying userinfo (`user:pass@host`, an empty `@` included) is refused as `unauthorized_target` and its URL is never echoed.
- **A row is best-effort**, like an audit row: it is written off the response path, a database fault is logged and the row is lost, and graceful shutdown drains the pending ones.
- **A streamed response of a plain HTTP call (`X-Stream-Response: 1`) is journaled when it is handed over**: one that breaks off later keeps the upstream's status.
- **It is not kept forever**: a daily job (03:37 UTC, `services/connection-calls-retention.ts`) deletes the rows recorded more than `CONNECTION_CALLS_RETENTION_DAYS` ago (default 90), for both doors. Deleting an organization deletes none of its rows: they leave with the same window.
- **The owner door answers `404` once the connection is deleted**, since ownership is read on the connection; the space door still lists its calls.

### Through MCP

**Through MCP.** The proxy route and the two tool routes are not in the operation catalog (`isExcludedOperation`, `apps/api/src/modules/mcp/catalog.ts`), so `invoke_operation` does not reach them.

The `mcp` module declares one tool and one discovery kind instead (`modules/mcp/integration-tools.ts`), to an external client: a bearer caller holding `mcp:invoke` and `credential-proxy:call-own` or `credential-proxy:call`, in a space that leaves the proxy open:

- the `integration_tool` kind of `search` and `describe`, which reads `GET /api/credential-proxy/tools` and filters and ranks its tools by `query` and `integration` (`not_ready`, `unlisted` and a `note` on truncation come with them; a listed connection's `scopes_granted` is cut at 20, its total in `scopes_granted_count`; `describe` returns one tool's schemas, `usage` and connections);
- `call_integration_tool`, which resolves one of them by its `id` through the same listing and runs it.

A run that [acts in Appstrate](RUN_TREES.md#a-run-that-acts-in-appstrate) and a chat message, told apart by a bearer only the platform mints (`calledByLoop`), are not offered `call_integration_tool`: an agent reaches an integration with the tools it holds of its own list. Their `integration_tool` kind lists that list's candidates instead (`modules/mcp/own-integrations.ts`): one item per integration placed in the person's personal space, switched on or not, with its known tools, `on_list`, `active`, `account`, the accounts and the tools awaiting approval. How one is added is said once, in the description of `search`. It is read from what the platform stores: no server is contacted, no call is journaled, and `credential_proxy_open` does not close it.

`call_integration_tool` is a root tool because it relays the upstream `CallToolResult` as is, which `invoke_operation` cannot. For `{ns}__api_call` (`api-call-batch.ts`), a batch of 1 to 50 requests to its integration, each dispatched in-process to `/proxy`, three in flight at a time, within 45 s (past it an entry is `not_sent`, or `no_answer_before_deadline` when it was sent); for a typed tool, one `POST /api/credential-proxy/tools/call`.

Every dispatch re-enters a route, so the guard, the rate limit (one bucket per route), the access rule and the journal are the route's own (it names no run: its calls are made outside one). An `api_call` request is typed arguments (method, target, headers, body, connection; the integration is the tool's), never a control header; a result entry is the upstream's answer (status, a few headers, a text body cut at a per-response cap, the whole result drawing on one byte budget) or the proxy's refusal, which does not stop the other requests.

The bounds are in `api-call-batch.ts`: a text body is cut at `max_response_bytes` (32 KiB by default, at most 256 KiB) and one result carries 256 KiB of bodies, as a relayed tool result does.

A result the platform cut carries its sentence on what was cut under `_meta["dev.appstrate/result-note"]` (`RESULT_NOTE_META_KEY`, `@appstrate/core/chat-contract`). The tool generates the proxy session and returns its id, so a later call can keep the upstream's cookies.

Every result of `call_integration_tool` past the tool's resolution, its refusal of the arguments included, carries `_meta["dev.appstrate/presentation"]` (`@appstrate/core/mcp-presentation`), naming the integration from the listing's `integrations`, a typed tool by the listing's `title` (else its upstream name) and an `api_call` by its request's method. A caller that sent a `progressToken` receives the same presentation in a progress notification once the tool is resolved, before the request leaves (`announcePresentation`, `modules/mcp/presentation.ts`). `docs/guides/connecting-mcp-clients.md` describes them for a client.

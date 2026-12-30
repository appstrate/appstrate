# Sidecar Protocol

The sidecar is the small server in a run's sandbox that runs the run's local integrations. It holds their credentials, spawns their MCP servers as runners, bounds where each runner may send traffic, and serves their tools to the platform. It never runs the agent loop and never calls a model.

This page is the reference for that protocol and for the rules on outbound traffic. Those rules include the ones for `api_call`, which the platform serves itself and shares with `appstrate run`. The routes are summarised in [`sandbox/sidecar/README.md`](../../sandbox/sidecar/README.md), and the integration model in [`INTEGRATIONS_RUNTIME.md`](./INTEGRATIONS_RUNTIME.md).

## Lifecycle

### When a run has a sidecar

The run's Pi loop runs in the platform process (`apps/api/src/services/run-launcher/in-process.ts`), never in a sandbox. A run gets a sandbox — the sidecar, one runner per local-source integration, and a workspace when the run has one — only when it carries a `source.kind: "local"` integration (`@appstrate/sandbox`, which gives the agent a terminal and files, is one).

A connect login that needs a sidecar gets one too, under a `connect_<hex>` id (`services/connect/connect-run-launcher.ts`).

`api_call` / `api_upload`, remote MCP servers, `none` integrations and the `@appstrate/platform` tools are served by the platform's tool sources (`apps/api/src/services/run-loop/tool-sources/`), never by the sidecar, and the model is called from the platform (`docs/architecture/RUN_COST.md`): the sidecar has no model route.

### Start

`openSandboxSession` (`apps/api/src/services/run-loop/sandbox-session.ts`) mints the control token, calls `SandboxBackend.startSandbox` (`@appstrate/core/platform-types`) of the backend `SANDBOX_ADAPTER` names (`docker` in core, `firecracker` from its module; with none configured a run that needs a sandbox is refused `409 sandbox_backend_missing`) with the sidecar's launch spec, the workspace flag and `maxLifetimeSeconds` (the run's timeout + its boot grace + 600 s), then polls `GET /health` (50 ms → 1 s backoff, 3 s per probe) until `REMOTE_INTEGRATION_CONNECT_DEADLINE_MS`, past which the run fails with `SandboxNotReadyError`.

Under Docker (`services/orchestrator/docker-sandbox-backend.ts`) a sandbox is the run's internal network `appstrate-exec-<runId>`, the sidecar and, with a workspace, its volume and holder container; the `controlUrl` the platform calls is the sidecar's container name when the platform itself runs on a Docker network, else a port published on `127.0.0.1`.

`initialize()` pulls `SIDECAR_IMAGE`, `RUNNER_IMAGE_PI` and the workspace images at boot, and the runtime-image warmer keeps `SIDECAR_IMAGE` and `RUNNER_IMAGE_PI` pinned on the host (`lib/boot.ts`, Docker backend only).

### While it runs

The platform probes `/health` every 5 s (3 s per probe); a sidecar silent for 60 s ends the session (`SandboxStoppedError`). A `401` from the sidecar is `SidecarTokenRejectedError`, and a redirect is refused (`SandboxRedirectError`: every request goes out with `redirect: "manual"`).

### Stop and lifetime

The platform sends a best-effort `POST /calls/flush` (4.5 s bound), closes its MCP client, then calls `stopSandbox` (15 s bound). The sidecar also ends itself at `SIDECAR_MAX_LIFETIME_SECONDS`, the spec's `maxLifetimeSeconds`, so a sandbox the platform lost does not outlive its run; the Docker backend enforces the same deadline from the host.

The sandbox reconciler (`services/orchestrator/sandbox-reconciler.ts`) stops a sandbox whose run has been terminal for more than 5 min and leaves an id it does not know (another platform's, a `connect_` one) alone, and at boot `cleanupOrphans` removes what a previous process left (`lib/boot.ts`).

## Control surface

### Routes

The routes are defined in `sandbox/sidecar/app.ts`. Each route's request and answer: `sandbox/sidecar/README.md`.

- `GET /health`
- `GET /integrations?wait_ms=` (the readiness report of the run's local integrations, `@appstrate/core/sidecar-types`)
- `POST /mcp` (the runners' tools, see **The MCP wire** below)
- `POST /calls/flush` (drains the call journal, see **Call journal** below)
- the workspace gateway, `GET|PUT /workspace/file` and `GET /workspace/list`.

A connect sidecar serves `/health` and `GET /connect/result?wait_ms=` only. The platform is the only client of every route.

### Authentication — the per-run network is NOT the boundary

Every route but `/health` requires the sandbox's `x-appstrate-sidecar-auth` token. One `app.use("*")` middleware in `sandbox/sidecar/app.ts` denies by DEFAULT — a route added later is protected without anyone remembering to say so — and compares the header in constant time (`timingSafeEqual`). A missing header, a wrong header, and a sidecar that was never handed a token are all 401; there is no unauthenticated fallback.

The control port also answers only a `Host` it expects (`sandbox/sidecar/control-host.ts`, the DNS-rebinding defence): an IP literal, `localhost`, `sidecar`, or the sidecar's own container name. `/mcp` also refuses a request that carries an `Origin` header (`403`).

**Why**: runners are not alone with the sidecar. `integration-runtime-adapter-docker.ts` attaches every runner to the same `appstrate-exec-<runId>` bridge, so without the token a `source.kind: "local"` integration could drive the other runners' tools, and their connections, with one `curl`. `--internal` blocks egress, not sibling-to-sibling traffic.

**What the token is**: a random secret per sandbox (32 bytes, base64url), minted by `mintSidecarAuthToken` (`sandbox-session.ts`, which connect logins call too) and handed to the sidecar as `SIDECAR_AUTH_TOKEN` through `services/orchestrator/sidecar-env.ts`; the platform keeps the other copy in memory.

It is NOT `RUN_TOKEN` and is not derived from it: the run token is what the sidecar presents to the platform, the auth token what the platform presents to the sidecar. On Firecracker the key is classified in `SIDECAR_SECRET_KEYS` (`modules/firecracker/credential-split.ts`), so it rides MMDS in memory instead of the at-rest config drive.

**Not covered by the token**: the per-connection egress / MITM listeners, the transparent plane, the DNS responder and the runners' forward proxies are their own listeners, not routes on this Hono app. Runners hold no token; the CONNECT listeners, the transparent splicers, the MITM listeners and the forward proxies attribute the connecting peer instead — by source IP in docker mode, by the uid owning the client socket in process mode (see "Runner egress allowlist" below).

The DNS responder does not: it answers any peer with the plane's own address, which grants nothing.

A network split was considered instead and rejected: the control port binds `LISTEN_HOST` (all addresses when unset) and the sidecar must stay reachable from the runner side for exactly those listeners, so splitting networks would not close `:8080` without per-interface binding.

### Large results

The sidecar budgets nothing. A runner's answer over 1 MiB is a JSON-RPC error of that call alone (`packages/mcp-transport/src/transports/subprocess.ts`).

A `resource_link` in a result is read from the runner that returned it, while the call is answered, and embedded as `resource` blocks, or as a text saying why it was not read, the whole within `SIDECAR_TOOL_RESULT_MAX_BYTES` (2 MiB, `sandbox/sidecar/linked-resources.ts`). The platform reads an exchange up to twice that; past it the call fails (`SandboxAnswerError`) and the session goes on.

What of a result the model reads is each run's own to decide, whichever runs share the sandbox: every tool result of a loop the platform runs goes through one spill decision (`spillTextIfOverBudget`, `packages/runner-pi/src/large-result/tool-output-spill.ts`, called by `largeResultFinisher`, with one `TokenBudget` per loop, which the Pi session tells at each assistant message the room its context has (`toolBudget` of `createPiSession`, `packages/runner-pi/src/pi-session.ts`), and one store per platform process, `largeResults`, where runs and chat messages each have their own share), as in the chat (`apps/api/src/services/chat-messages/loop.ts`).

A result is budgeted whole, all its `text` blocks together; over the inline cap, over what the results of one assistant message may take together (`TURN_BUDGET_TOKENS`), or once the context has no room left before the reply's reserve, a run with a workspace receives the kept text as a file under `resources/` of its workspace, and a loop without one, the chat included, a link it reads with `read_resource`, by range or by pattern (`packages/runner-pi/src/read-resource-tool.ts`).

Text that cannot be spilled (an `isError` result, a full store) is cut to a head and a tail sized to the inline cap, around a marker naming why; an output of 256 estimated tokens or less is always inline. Each store has its own bounds (`createLargeResultStore`).

### Workspace gateway on the Docker engine

In docker sandboxes the gateway reads and writes the run's files through the engine's archive API on the workspace holder (`createDockerArchiveBackend`, `sandbox/sidecar/workspace-gateway.ts`), and the runner can change the volume between the gateway's check of a parent and the write.

What keeps a write inside the volume is the engine: Docker Engine 29.7.1 and newer confine an archive entry to its destination, an engine older than 29.7 writes it through a link out of it, and 29.7.0 refuses the write. The gateway's parent check refuses what it can see and is not that guarantee.

So the Docker sandbox backend's `initialize()` asks the engine (`probeArchiveConfinement`, `apps/api/src/services/orchestrator/engine-confinement-probe.ts`: an archive planting a link to `/` in a throwaway volume, a second one writing a file through it, then where the file is and the holder's filesystem changes).

The engine is found confining on positive evidence only: the write succeeded, the file is at the volume's root, where a confining engine resolves the link, and nothing changed outside the mount point. A change outside it is an escape; a refused or failed write, or a file that is not there, proves nothing; both fail `initialize()` with the detail (socket, version, and the changed paths or the engine's answer) in the platform's log.

No sandbox starts until a probe has found the engine confining: `startSandbox` answers every other state with one sentence that names neither the socket nor the version (its error becomes a run's), and a later probe that errors without answering leaves the last answer standing. The verdict is this process's, taken at initialize: until an initialize succeeds the background retry asks again, so an upgraded engine is accepted without a restart; after it, replacing the engine under a running platform requires restarting the platform.

### Forwarded LLM request headers

This is the rule of the platform's LLM proxy, not of the sidecar, which has no model route.

One policy, `forwardedLlmRequestHeaders` (`packages/connect/src/llm-request-headers.ts`), used by the platform's LLM proxy (`apps/api/src/services/llm-proxy/helpers.ts`).

It is a denylist, so a header a Pi upgrade adds for a new provider keeps working: every header Pi sent goes upstream except two sets, each file being the authority for its exact names and prefixes.

1. The shared rule `isPlatformRequestHeader` (`packages/connect/src/platform-request-headers.ts`), which the credential proxy (`/api/credential-proxy/proxy`) reads too: the headers describing the platform's own inbound request. Five families:

   - the caller's platform credential (`authorization`, `cookie`)
   - tenancy, run and role preview (`x-org-id`, `x-space-id`, `x-run-id`, `x-view-as`)
   - the platform's markers and versioning (`x-appstrate-*`, `appstrate-*`)
   - the network path to the platform (`forwarded`, `via`, `x-forwarded-*`, `x-real-ip`, `true-client-ip`, `x-client-ip`, `x-original-forwarded-for`, `cdn-loop`, every Cloudflare `cf-*` header)
   - identity asserted by an auth proxy in front of the platform (`x-amzn-oidc-*`, `x-ms-client-principal*`, `x-ms-token-*`, `x-goog-iap-*`, `x-goog-authenticated-user-*`, `x-auth-request-*`).

   The rule exempts the Cloudflare Access service-token pair (`cf-access-client-id`, `cf-access-client-secret`), which a credential-proxy caller sends as its own credential for an upstream behind Cloudflare Access.

2. What only an LLM proxy drops, kept in the LLM policy: transport (`host`, `content-length`, `accept-encoding`, the RFC 7230 hop-by-hop headers); vendor credential slots (`x-api-key`, `x-goog-api-key`, `api-key`, and that same Cloudflare Access pair, since here the stored credential is the upstream's auth); vendor account scoping (`openai-organization`, `openai-project`); and request-rewriting overrides (`x-http-method-override`, `x-http-method`, `x-method-override`, `x-original-url`, `x-rewrite-url`).

The LLM proxy then adds its billing guard on the result (`upstreamHeaders`: `anthropic-beta` narrowed to Pi's own betas, `x-anthropic-beta` dropped, on every wire) and sets the upstream's auth. The Google adapter also drops `x-goog-user-project`, which names the project Google bills.

## `api_call` rules

`api_call` and `api_upload` are the platform's tools, not the sidecar's. The rules of this part are applied by the platform credential proxy and, where stated, by the CLI's local resolver.

### Templating and URL check

`api_call` substitutes `{{field}}` placeholders anywhere in the target URL (a path segment, a query value) and in headers (and in the request body if `substituteBody: true`), each value encoded for the place it takes (`prepareApiCallRequest`, `@appstrate/afps-runtime/resolvers`, shared by the platform credential proxy and the CLI resolver: one URL component, a header value, a body by its `Content-Type`, refused when it holds a placeholder under a media type with no encoder; a value its place cannot carry is a `credential_unusable`), validates the rendered URL against `auths.{key}.authorized_uris` per integration.

### Credential-exfiltration guard

The guard is `credentialUrlPolicy` (`@appstrate/afps-runtime/resolvers`), shared by the platform credential proxy and the CLI resolver. A call that carries a credential — one templated into the target, a header or a substituted body (scanned on exactly the strings substituted — buffered text, multipart field templates, JSON leaves), or one the proxy injects itself (`injectsCredential`) — drops `allow_all_uris`, and an `authorized_uris` entry whose host the caller picks (`https://**`, `https://*.com/**`, `https://*.github.io/**`: `isHostUnboundedUriPattern`, `@appstrate/afps-shared/authorized-uris`) refuses it.

A wildcard host is bounded only under a literal registrable domain, judged with the Public Suffix List, ICANN and private sections (`tldts`): `https://*.example.com/**`, `https://*.example.co.uk/**` and `https://*.amazonaws.com/**` are bounded; `https://*.co.uk/**`, `https://*.github.io/**`, `https://*.googleapis.com/**` or `https://*.workers.dev/**` are not, nor is a wildcard over a suffix whose children the list makes public; a literal host is bounded whatever its suffix, and so is a host rendered from the connection (`https://{$credential.shop_domain}/**`), which the user who entered it chose.

Two functions of that module apply the rule. `isHostUnboundedUriPattern` judges the entry, at manifest write and on the rendered list before a call, so a stored manifest whose wildcard it no longer bounds keeps loading and has its credential refused on every call. `wildcardMatchStaysWithinBound` judges the target, through `credentialStaysWithinBound`: a host `*` spans dots, so a credential goes to a host a wildcard matched only when that host's own registrable domain lies inside the literal labels right of the wildcard — `https://*.amazonaws.com/**` carries it to `sts.amazonaws.com` or `iam.amazonaws.com`, never to a host of a whole region the list names (every `*.us-east-1.amazonaws.com`) nor to any S3 host (`s3.amazonaws.com`, `bucket.s3.eu-west-1.amazonaws.com`), nor to an IP.

The guard refuses such a target (`refuse: "beyond_bound"`, reported as `credential_exfiltration_refused` like `exfiltration`, its message naming the host to list as the target template names it), the MITM listener too (`reason: "credential target beyond its wildcard's registrable domain"`), and `fetchApiCall` follows such a redirect hop without the credential headers, an injected query parameter, Cookie or body. A call carrying no credential is matched as before.

The list bounds only the suffixes their operators declare there: a wildcard like `https://*.amazonaws.com/**` still reaches customer-named endpoints AWS has not listed (`search-<domain>.eu-west-1.es.amazonaws.com`, a regional search domain), so list hosts literally where that matters.

Every reader of an entry (this rule, the URL matcher, the runner egress policy, the literal-host pin) goes through one parser, `parseAuthorizedUriPattern`: an entry whose authority (after `scheme://`, up to the first `/`) is empty, is not spelled as WHATWG serialises it (only case and a default port may differ), or holds `%`, `\`, `@`, `?`, `#`, whitespace, a control or non-ASCII character is malformed — it matches nothing and counts as host-unbounded.

The target and every hop must then match `authorized_uris` as rendered for the call's connection — only a URL-form entry the manifest declares (`{$credential.site_url}/**`) can bring a credential value in, never an implicit widening from any URL-valued field (its origin is often shared by tenants, e.g. `hooks.slack.com`); with none left, the call is refused (`unauthorized_target`), so a connection left with no entry has every call refused.

An auth that declares no `authorized_uris` and not `allow_all_uris` has every call refused as well, credential or not (`refuse: "unauthorized"`; the platform proxy answers `403 unauthorized_target`) — an empty authorized set authorizes nothing (AFPS §7.9), never an SSRF-gated relay to any host.

The platform refuses a value that would drop an entry when the connection is created or its credentials are updated (`unrenderableAuthorizedUriFields`, `@appstrate/afps-shared/authorized-uris`), so that state is reached only by a connection stored before the check. It refuses in the same place a credential field that gives an entry a private literal host or a malformed authority (`unreachableHostFields`, `services/connect/fields-strategy.ts`), whatever the integration's source: the literal-host pin exempts neither an `api_call` nor a runner for a host the connection names.

**What this covers, and what it does not.** A TEMPLATED credential cannot leave the rendered `authorized_uris` — a host+path bound, not a tenant bound: an allowlisted multi-tenant API (`https://discord.com/api/**`) still reaches other tenants' endpoints on that path.

An injected credential is bounded at manifest write as well: an auth whose credential the proxy injects over HTTP must name its hosts — `allow_all_uris: true`, no `authorized_uris`, or a host-unbounded entry is refused (`findUnboundedInjectedCredentials`, `@appstrate/core/integration`) — and the MITM listener refuses such a call too (`request-refused`, `reason: "credential not host-bounded"`).

The write-time check covers only an auth whose credential the proxy injects over HTTP; a credential delivered by `env` or `files`, or reached through the runner's egress (the CONNECT listener and the transparent plane), is bound by the allowlist match alone, without the run-time registrable-domain check of the target.

Two paths send a credential to a URL no agent picks and keep the allowlist match alone, as AFPS §7.9 allows: the connect login engine substitutes the user's `{{input}}` values into the login URL the manifest author wrote, and the remote MCP transport injects into the manifest's `server.url`.

Messages name the target host as the target TEMPLATE names it (`templateHost`: `{{field}}` for each rendered part, a literal host as written), so an echo never holds a value nor tells whether a guessed host matches one; redirect hosts, chosen by the upstream, keep the value scrub (`redactCredentialHost`, `redactionFields`).

### SSRF layering

These tiers apply to the target and to every redirect hop.

Three tiers, all sharing the single blocklist in `@appstrate/afps-shared/ssrf`.

1. literal floor — `isBlockedUrl` refuses IP-literal/known-internal targets everywhere
2. DNS rebind layer — `resolveAndCheckHost` (`@appstrate/afps-shared/ssrf-dns`) resolves every A/AAAA record and refuses if ANY lands in a blocked range (fail-closed on every hop: a target or redirect hop with no DNS answer is refused `upstream_unresolvable`, a blocked one `blocked_target` — the platform proxy's 502 and 403; a run's `api_call` throws the code as its error)
3. resolve-and-pin — an `api_call`, on both paths — the platform credential proxy, in a run and outside one, and the CLI resolver (`fetchApiCall`, `@appstrate/afps-runtime/resolvers`, over `guardedFetchChain` in `@appstrate/afps-shared/guarded-fetch`), connects each hop to the DNS-validated address by default (logical hostname kept on `Host` + TLS SNI), and so do the raw-socket egress paths (forward proxy, egress listener) and the MITM listener's upstream request (`guardedFetch`, its redirect returned unfollowed; the check at CONNECT gates the leaf mint only).

The pin is off only for a call routed through a Bun `proxy` (the proxy resolves the name and matches its ACLs on it) or a test-injected transport. The platform's CIMD metadata-document fetch is its own pinned boundary (below).

#### Internal hosts

One rule, in `fetchApiCall`, for both `api_call` paths: a host skips the SSRF gate only when two parties agree.

The manifest must name it in a DECLARED `authorized_uris` entry (never one rendered from a connection value) whose host segment is wildcard-free (`hostLiterallyAllowlisted`, `@appstrate/afps-shared/authorized-uris`), never under `allow_all_uris`: a glob-host entry (`https://**`) never exempts, the concrete host being agent-chosen. And the operator of the network the call leaves from must allow that host (`internalHost`, required, no default): on the platform credential proxy, `EGRESS_ALLOW_INTERNAL_HOSTS`; on `appstrate run --integrations=local`, always, since the network is the caller's own. A manifest alone never opens the operator's network, and an operator-listed host the manifest does not name literally stays gated, whether the agent, a connection value or a redirect picked it.

For an `api_call`, which speaks HTTP only, the rule is per host and the same on every redirect hop: scheme, port and path are the allowlist's to bound, not the exemption's.

Listing a loopback name (`localhost`, `127.0.0.1`) or `host.docker.internal` for a local model also lets every `api_call` whose manifest names it reach that address as the platform sees it (its own loopback): on a multi-tenant instance, list only hosts every organization may reach. A local runner's egress listeners apply a narrower form, per port and never loopback: "Runner egress allowlist" → "SSRF floor" below.

### CIMD metadata fetch

The boundary is `@better-auth/cimd/node`'s transport — HTTPS only, a single `dns.lookup(all: true)` whose every answer must be publicly routable, the connection pinned to that address through Node's `lookup` option, no redirect following, a 5 s timeout and a 5 KB body cap.

On top of it the platform's `isCimdMetadataDocumentUrlAllowed` hook (`modules/oidc/auth/plugins.ts`) applies the LITERAL denylist from `@appstrate/afps-shared/ssrf` — it resolves no DNS, so it re-opens no rebind window — which is what refuses the Docker names `sidecar`, `agent` and `host.docker.internal`: ordinary names that upstream's public-routability check lets through because they resolve nowhere outside a container.

### Redirect handling

Redirects are followed by `fetchApiCall`, one implementation for the platform credential proxy and the CLI resolver. It follows each 30x itself, to capture `Set-Cookie` from every hop. Three defence-in-depth rules apply to every hop:

1. per-hop SSRF gate (literal + DNS, pinned) refuses redirects to loopback/RFC1918/link-local/metadata regardless of `allowAllUris`
2. per-hop `authorized_uris` check: an off-allowlist redirect is never followed — its 3xx is returned to the caller as the upstream sent it (status, `Location`, body; a `name=value` pair repeating a credential injected as a query parameter reads `name=REDACTED` in any header), nothing sent to that host and no DNS resolution of it (GitHub Actions logs, for example, redirect to signed blob-storage URLs the agent fetches itself), except on a call that substitutes a `{{credential_field}}` (an upstream routinely carries the query string into `Location`), where it is refused as `unauthorized_target` (the platform proxy's 403), the message naming the host only
3. one credential rule — a hop to an origin the allowlist names keeps the credential headers, a credential injected as a query parameter, Cookie and body (Dropbox `api ⇄ content`, Twilio `api ⇄ lookups ⇄ verify`); any other origin change strips them.

Userinfo + fragment are stripped from every redirect `Location` before policy checks and before re-issuing the fetch (no attacker-injected basic-auth on the next hop). A streaming body cannot be replayed, so its 30x is returned unfollowed (the credential stays on the initial, allowlist-checked origin); only the platform proxy sends one. Every exchange has a 30 s deadline (`API_CALL_TIMEOUT_MS`).

### Sticky-cookie jar scoping

A `Set-Cookie` lands in the bucket of the origin that sent it — each redirect hop's own origin, host-only as in RFC 6265, never the initial target's — keyed by `(credential scope, gate, origin)`.

The rule is `cookieScope` in `packages/afps-runtime/src/resolvers/cookie-jar.ts`. The jar exists on the credential proxy route, per `X-Session-Id` session, and for a run's `api_call`, one per connection for the run: `runCookieJar`, `apps/api/src/services/run-loop/tool-sources/api-source.ts`, in the memory of the process hosting the loop, released when the run's tool sources close; `appstrate run` with a creds file keeps one per integration for the run, `LocalIntegrationResolver`.

A cookie keeps its expiry — `Max-Age` (capped at 400 days, RFC 6265bis), else `Expires` (RFC 6265 §5.2.1–5.2.2), as an absolute time taken at capture — and an expired one is never sent (checked when the header is composed, purged from its bucket at that bucket's next capture); one with neither attribute lives as long as the jar (the `X-Session-Id` session, or the run).

A call sends ONE `Cookie` header, by name: sibling-origin cookies < the injected credential / caller cookies < the target's own-origin cookies, so a rotated session sticks, a deleted or expired one falls back to the credential, and no other host can override it. Sibling origins are folded in only when both hosts are named LITERALLY by a declared `authorized_uris` entry (`hostLiterallyAllowlisted`, the manifest half of the SSRF exemption); `allow_all_uris` and a glob-matched host (`https://**`, `https://*.zendesk.com/**`) keep strictly origin-scoped buckets, since the host is agent-chosen there.

A cookie captured over https never reaches a non-https request (RFC 6265 `Secure`, applied to every https-captured cookie since only the expiry is stored, not the `Secure` attribute), so neither a literal `http:` sibling nor an https→http redirect carries it in cleartext.

Cookies are host-only — `Domain` is ignored: a cookie `id.vendor.example` sets with `Domain=vendor.example` does not reach `www.vendor.example` unless both hosts are literal `authorized_uris` entries (the remedy: list both). Honouring `Domain` safely would need the Public Suffix List, and the glob / `allow_all_uris` case is exactly the cross-tenant boundary. `Path` is ignored likewise: a same-name cookie scoped to another path shadows the injected one on every path of that origin.

A bucket keeps at most 50 cookies (RFC 6265 §6.1's per-domain floor), evicting the least recently set names, so an upstream minting per-request names cannot grow the header into a 431.

The redirect follower composes every hop's header, the first included, from the call's uncomposed `Cookie`, so a cookie deleted mid-chain falls back on the next hop; once it strips credentials on a cross-origin hop, that `Cookie` is dropped for the rest of the chain. The `substitutesCredential` guard does not cover replay — a replayed cookie carries no `{{field}}` template — and for `connect.tool` session integrations the cookie IS the whole credential.

### Transparent pass-through

An `api_call` returns the upstream's status and body as sent. A text body past the proxy's size limit is cut, the result saying so beside the body, never in it (`[response truncated by the proxy's size limit]` under the status line, `truncated: true` in the descriptor of a body written to `responseMode.toFile`, whose file holds the bytes received), and a binary one is the tool's error (`upstream_response_too_large`), none of it kept; the REST route cuts either, signalled by `X-Truncated: true`. A failure the proxy answers itself (credential fetch, URL policy, unreachable upstream) is the tool's error, never a 4xx/5xx.

### Upstream metadata envelope

The envelope is `_meta["dev.appstrate/upstream"]`. every `{ns}__api_call` result the platform returns (`tool-sources/api-source.ts`) carries `{ status, headers }`: the upstream's status and an allowlisted projection of its headers (`UPSTREAM_HEADER_ALLOWLIST`: no Set-Cookie, no Authorization), plus `truncated` when a text body was cut. `_meta` never reaches the model: the run's result finisher (`withApiCallStatusLine`, `packages/runner-pi/src/api-call-files.ts`) leads the result of the platform's own `api_call` source (`servesApiCalls`), never a third-party server's, with `[api_call status=…]`, plus the `Location` of a 3xx returned unfollowed and the seconds `Retry-After` asks to wait (`retry_after`). The descriptor of a body written to `responseMode.toFile` (`saveApiCallResponse`) carries the same, plus `excerpt`, the start of a 4xx or 5xx text body (`errorExcerpt`). A call that gets no upstream answer is the tool's error, `<code>: <message>`.

## Local runners

### A local integration runner is only as isolated as the thing that spawned it

A `source.kind: "local"` integration runs third-party bytes, and the sidecar holds the sandbox's whole credential surface in its own environment (the run token, its control token, the `PROXY_URL` credentials, the decrypted credentials of the run's local integrations).

The docker adapter puts a container between the two; the Firecracker guest supervisor puts a microVM plus a uid per runner (it sets `APPSTRATE_RUNNER_EXEC` to a setuid wrapper every runner execs through, and `APPSTRATE_RUNNER_UIDS` to the uid pool that wrapper accepts). Without those two variables there is neither: the runner would be a plain same-uid child, and a same-uid process reads its parent's environment out of `/proc/<pid>/environ` in one syscall.

**The env allowlist in `SubprocessTransport` does not close that** — it bounds what the sidecar HANDS the child, not what the child can reach — and no portable primitive fixes it (user namespaces / `PR_SET_DUMPABLE` / `hidepid` / landlock / seccomp are Linux-only and unreachable from Bun, and `Bun.spawn` exposes no `uid`/`gid` option at all — passing one neither errors nor takes effect — so a "mitigation" there would be a false assurance rather than a boundary).

So the boundary is admission, not scrubbing: `integration-runtime-adapter-process.ts` **refuses to spawn** a local runner unless `APPSTRATE_RUNNER_EXEC` names a regular file carrying the setuid bit and `APPSTRATE_RUNNER_UIDS` parses as a `<first>-<last>` uid range (the setuid bit is what is checked because a file without it cannot change the child's uid, whatever it does once running — any executable, `/usr/bin/env` included, would otherwise pass and leave the runner on the sidecar's uid), and the refusal names the remedies (`SANDBOX_ADAPTER=docker` or `SANDBOX_ADAPTER=firecracker`).

It costs almost nothing in practice: nearly every integration shipped in `system-packages/` is `source.kind: "none"` (api_call only) or `remote` — neither spawns anything — and the `local` ones (`@appstrate/github-git`, `@appstrate/ssh`, `@appstrate/sandbox`) are first-party. `remote` and `none` integrations never reach a sandbox: the platform serves them.

### Runner egress allowlist

A local runner holds a decrypted secret, so where it may send traffic is bounded by its connection's **rendered** `authorized_uris` (`IntegrationSpawnSpec.egress`; how it is rendered: `docs/architecture/INTEGRATIONS_RUNTIME.md`).

Every runner egress path enforces it, compiled once by `compileRunnerEgressPolicy` (`sandbox/sidecar/ssrf.ts`, over `compileEgressPolicy` from `@appstrate/afps-shared/authorized-uris`): the CONNECT listener checks `host:port` after the SSRF literal floor and before resolve-and-pin, then relays the server's bytes at once (a server-speaks-first banner, SSH or SMTP, is not held back) and vets only the client's first bytes: a TLS ClientHello whose SNI the policy does not grant, or that is not self-contained in the first record, is refused; first bytes that are not TLS (plaintext HTTP, a STARTTLS protocol) are relayed without an SNI check; a tunnel where neither side sends within the preamble timeout is closed with an event.

The same listener is an HTTP proxy like a runner's forward proxy: besides CONNECT, it relays each absolute-form `http://` request (what a proxy-aware client sends to `HTTP_PROXY`), vetting that URL's host and port like a CONNECT target, with the URL authority as `Host` (RFC 9112 §3.2.2) and hop-by-hop headers stripped from the request and the response.

Keep-alive and pipelining are allowed, the requests on a connection vetted one by one, in order, and answered in order (a request pipelined behind a refused one is dropped unvetted, as a refusal closes the connection); `Connection: close` closes the connection after the response; a client that leaves before the whole answer cancels the upstream request; each runner's relay opens its own upstream connections (no pool shared across runners).

The relayed path is the URL parser's form of it (WHATWG: dot segments resolved, some characters percent-encoded); the vetting ignores the path. Origin-form and `https://` absolute-form requests answer 405, a malformed or oversized head Bun's own 400/431; an upstream `101` answers 502 and a `CONNECT` whose port is not 1–65535 answers 400, here and on the forward proxy.

On every tunnel (this listener's CONNECT, the transparent plane, the forward proxy; `relaySockets` and `tieSockets` in `connect-tunnel.ts`) a FIN is relayed as a FIN, so each direction ends on its own: a client may half-close and still read the answer.

Once one side is fully closed, what is queued for the other is flushed before it is destroyed; a close while the upstream is still dialing destroys the upstream; the idle timeout destroys both sides, half-open or not; a FIN before the tunnel's first bytes closes the tunnel. On the two CONNECT listeners the other direction stops at the client: Bun's `http.Server` stops reading a CONNECT socket once its own side has ended, so what a client sends after the upstream's FIN is dropped; the transparent plane relays it.

The MITM listener answers 405 to any plain-HTTP request, because it injects credentials and would send them in cleartext; the transparent plane checks SNI / `Host` against the policy of the runner the peer belongs to; the MITM listener checks the SNI, at the port the runner CONNECTed to, before minting a leaf cert, forwards to that same port, and checks every decrypted request URL, answering 403 (`request-refused`, `reason: "not-authorized"`) instead of forwarding it un-injected.

#### SSRF floor

Every listener applies it (literal + resolve-and-pin) to the host it dials — the CONNECT target and each relayed `http://` request's host, the transparent SNI / `Host`, the MITM SNI and each of its upstream requests' host — except a `(host, port)` meeting all four conditions: the operator lists the host in `EGRESS_ALLOW_INTERNAL_HOSTS`; `allow_all_uris` is off; a DECLARED `authorized_uris` entry (`IntegrationSpawnSpec.egress.declaredUris`) with no `{` or `*` in its authority allows that host and port under the port rule below (`https://intranet.corp/**` → 443 only, `http://intranet.corp:8080/**` → 8080; a templated port or a port glob such as `intranet.corp:*` exempts nothing); and the host is neither loopback nor one of the sidecar's own addresses.

The port is part of it because a runner gets raw TCP through CONNECT.

An exempt host is still resolved and pinned, against that floor, on every path, each MITM upstream request included: never loopback nor the sidecar's own addresses (its interfaces, read at each check), literal or resolved, since dialled from the sidecar either is the sidecar itself, so a listed name resolving to one stays refused. The floor is "never the sidecar", not "never this host": an exempt name resolving to another address of the sidecar's host (a bridge or LAN IP, `host.docker.internal`) is reachable on its declared ports. A host a glob or a connection value chose (`ssh://{$credential.host}:…`) is never exempt, and the allowlist check is unchanged.

Any organization's runner whose manifest names a listed host reaches it on every port that manifest names literally: on a multi-tenant instance, list only hosts every organization may reach. An `api_call` keeps its per-host rule ("Internal hosts" above), so a loopback name listed for a local model still serves `api_call` and the platform's model calls.

Under `SANDBOX_ADAPTER=firecracker` the runner host's `FIRECRACKER_EGRESS_DENY_CIDRS` (default: RFC1918, CGNAT `100.64.0.0/10` — Tailscale included —, link-local and other reserved ranges) also drops the dial, so a listed private host needs that list narrowed (`FIRECRACKER.md`). That list is the runner host's forward chain for every guest: narrowing a range removes that range's L3 backstop for every run on that host, leaving only this app-layer floor. The exemption ships in the sidecar, i.e. in the release's Firecracker rootfs, so the runner's artifacts must be pinned to the platform's release.

#### Port rule and transports

The rule is applied at TCP level: only `scheme://` patterns grant anything and the path is ignored; an explicit `:port` grants that port; without one a pattern grants ONLY its scheme's default port (https/wss 443, http/ws 80, ssh/sftp 22), and an unknown scheme without a port grants nothing; a bare `scheme://**` stays the catch-all (any host, any port). `mtls` runners get the CONNECT and transparent routes too: they relay blindly, so client-certificate TLS works end to end.

**uv runners**: `uv run` materialises the bundle's venv at startup from the package index, through the runner's own egress, so the index (`pypi.org` + `files.pythonhosted.org`, or a private one) is reachable only if the integration's `authorized_uris` declares it; otherwise the bundle must vendor its dependencies. There is no platform exception: a runner reaches exactly what its manifest declares.

#### Residual limits

1. The blind paths (CONNECT, transparent) bind the TLS SNI, which stops SNI-routed fronting through a shared CDN front, but inspect neither the HTTP `Host` inside TLS nor HTTP/2 connection coalescing, so a CDN-fronted entry bounds the front, not the tenant behind it; plaintext HTTP is not `Host`-checked on CONNECT at all (first request included), and on the transparent plane only a connection's first request is; each absolute-form `http://` request is vetted on its URL's authority and carries it as `Host`, whatever the client sent. Only the MITM path checks the full URL of every request.

   The CONNECT listener vets the outer SNI only: a ClientHello without SNI, or with Encrypted Client Hello, is relayed (refusing ECH would break Chrome-based runners, which send GREASE ECH), so an ECH-capable CDN front bounds the front, not the inner name.

2. Runners on one per-run network can reach each other directly: inter-container traffic stays enabled because the runners reach the sidecar over that bridge, so two hostile runners in one run can relay through the one with the wider policy.

   Under `SANDBOX_EGRESS=closed` this is the route out left to the sandbox's code: a sibling runner of the same run with a wider allowlist. Closing it needs a network per runner (not done).

   The process-mode counterpart is the same class: runners sharing one Firecracker guest share its loopback and its abstract unix socket namespace, so two hostile runners can talk over `127.0.0.1` or hand each other connected sockets (`SCM_RIGHTS` over an abstract socket, which no file permission guards), and the narrower one can borrow the wider one's route. Separate uids and private groups do keep each runner's files, HOME and `/proc/<pid>/environ` (its decrypted credentials) out of its siblings' reach.

#### Peer checks

Each listener checks who is connecting, and every adapter attributes peers to its own runners (`IntegrationRuntimeAdapter.peerAttribution()`): a per-integration listener admits only its own runner, the transparent plane uses the peer's runner policy and refuses any other peer, and a runner's forward proxy admits that runner only (`sandbox/sidecar/forward-proxy.ts`). Every such refusal is logged with `reason: "peer-not-allowed"` — as `integration egress event`, `integration mitm event` (`connect-rejected`), `transparent egress event`, or `forward proxy event` (`request-refused` / `tunnel-refused`, with the target and the peer address). A failed lookup refuses the peer everywhere.

_Docker_: every runner is on the same per-run bridge as the other runners, so `runner-peers.ts` maps a peer IP to the runner container it belongs to (registered at spawn, resolved lazily through `docker network inspect`). With no runner registered the lookup makes no Docker call (every peer is "not a runner"); an IP that is not a registered runner's is "not a runner"; only a failed `docker network inspect` refuses the peer.

_Process mode_: runners share `127.0.0.1` with the sidecar, so the process adapter tells them apart by uid instead: each runner execs on a uid of its own from the `APPSTRATE_RUNNER_UIDS` pool, and a peer is attributed through `/proc/net/tcp` — the ESTABLISHED row keyed by the connection's exact 4-tuple (peer end as local, listener end as remote) names the uid owning the client socket (`socketOwnerUid`). A uid outside the pool is "not a runner"; a pool uid no runner holds, no matching row, or an unreadable table refuses the peer. The guest firewall gives the pool loopback only, so every route out of a runner crosses one of these listeners (`FIRECRACKER.md` → guest firewall).

The MITM listener's inner TLS servers (one per upstream authority, `host:port`) inject credentials into whatever reaches them and check no peer themselves, so they listen on unix sockets in a 0700 sidecar-owned directory, not on a loopback port: no process sharing the loopback (a runner) can reach one except through the outer listener's peer check.

### Transparent egress for `delivery.env` integrations

The plain CONNECT egress listener assumes a proxy-cooperative HTTP client, but most third-party MCP servers ship clients that ignore `HTTPS_PROXY` (undici/`fetch`) or speak non-CONNECT forward-proxy for HTTPS (axios → 405). In docker mode the sidecar therefore also mounts a per-run **transparent plane**: a UDP :53 responder (`integration-dns-responder.ts`) answers every external A query with the sidecar's own IP on the per-run bridge.

SNI-passthrough splicers on :443/:80 (`integration-transparent-listener.ts`) peek the TLS ClientHello SNI (or the plain-HTTP `Host`, refusing a head that names two hosts: a repeated `Host`, or an absolute-form target for another one; only the first head of a connection is read, a later request on the same kept-alive connection is spliced unread to the same pinned address), check the name, at the listener's own port, against the connecting runner's own allowlist (before any DNS resolution of it), apply the **identical SSRF floor** (literal + resolve-and-pin), and blind-splice raw TCP — no TLS termination, no CA, cert pinning keeps working.

Runner containers whose egress is the plain CONNECT kind get `--dns <sidecarIP>` (Docker's embedded DNS still serves the `sidecar` alias locally and only forwards external lookups); MITM-delivery runners are excluded (splicing would bypass credential injection). A runner's forward proxy (`network: "proxy"`) is plain-CONNECT too: the splicers refuse it (its policy allows nothing) and its proxy resolves names sidecar-side.

Under `SANDBOX_EGRESS=closed` a runner that requests a network gets none, only an empty `egress` policy: the CONNECT listener and the plane refuse every destination (`tunnel-refused`, `reason: "not-authorized"`, answered with RFC 9209 `Proxy-Status: appstrate-sidecar; error=http_request_denied`), and its external names resolve only to the sidecar, or not at all.

The platform grants the sidecar `net.ipv4.ip_unprivileged_port_start=0` (netns-scoped sysctl, `CapDrop: ["ALL"]` intact) only when the sandbox has integrations or serves a workspace (`docker-run-resources.ts`). Requires Docker ≥ 27 for embedded-DNS forwarding on `internal` networks.

**Process mode** mounts the same plane (one builder, `startTransparentEgressPlane`) on `127.0.0.1`, which only a Firecracker guest reaches (process mode spawns runners only on a runner uid pool), and starts it on the first plain-CONNECT runner's spawn: the responder answers with `127.0.0.1`, and the splicers bind `127.0.0.1:443`/`:80`.

A run whose runners are all MITM-delivery starts no plane, so their redirected DNS lands on an unbound `127.0.0.1:53` and fails closed. The runners share the guest's `/etc/resolv.conf` with the sidecar, which needs real DNS, so there is no `--dns`: the guest nftables redirect UDP/53 from the runner uid pool to `127.0.0.1:53` in the kernel (`FIRECRACKER.md` → guest firewall).

Instead of the sysctl, the guest supervisor starts the sidecar with ambient `CAP_NET_BIND_SERVICE`, so only the sidecar can hold :53/:443/:80 and no runner can squat them first. The redirect is per uid, not per egress kind, so a MITM-delivery runner's lookups land on the plane too, and the plane refuses its connections, as in docker.

Setup failure, in either mode, degrades gracefully to the proxy-env-only contract.

### Upstream rejection streak

A 401 on an injected credential goes to the platform `/refresh` (the per-auth cooldown on the MITM listener), which counts it against a credential it cannot refresh and answers `502` below `INTEGRATION_REFRESH_MAX_FAILURES`, `410` once flagged.

The count is a streak that a success ends: the credentials source (`integration-credentials-source.ts`) holds a pending streak — `rejection_streak` in the boot payload, or a `502` it received for a non-OAuth2 auth in this run — and the first 2xx on the injected credential afterwards, from the MITM listener, is journaled with that credential's revision (`streakEndingRevision`): its call record carries `credential_revision`, goes out at once, and the platform resets the count.

With nothing pending no record carries it; a header or query parameter the caller overrides, or a credential the agent substitutes itself (`credentialInjection` other than `inject`) reports neither a rejection nor a success. The source holds the payload's `credential_revision` and sends it on both calls; a `200` from `/refresh` replaces the payload and its pending streak (it may hold a credential that replaced the one in use). A record that is refused or fails is logged and not retried (the next run's boot payload announces the streak again).

### Call journal

Every upstream call the sidecar dispatches for an integration is journaled in the platform's `connection_calls` (`docs/architecture/INTEGRATIONS_RUNTIME.md`, **Call journal**).

`call-reporter.ts` queues one record per call that may have reached the upstream,
from its final attempt:

| Field                             | Value                                                                                                                                                                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `call_id`                         | A UUIDv7 minted by the sidecar.                                                                                                                                                                                              |
| `called_at`, `duration_ms`        | The call's start, read from the clock where the duration starts, and its duration.                                                                                                                                           |
| `integration_id`, `connection_id` | What the call was made for.                                                                                                                                                                                                  |
| `method`, `host`                  | `host` is the target's host as the caller wrote it (a `{{field}}` stays as written, so no value crosses the wire), or `null` for an operation of a local MCP server (below).                                                 |
| `outcome`                         | The upstream's status, or the failure code of a call that was sent (`upstream_timeout`, `upstream_unreachable`, `upstream_unresolvable`, `blocked_target`, `unauthorized_target`). A refusal before dispatch writes nothing. |
| `tool`                            | For a local MCP server's `tools/call` only (below).                                                                                                                                                                          |
| `credential_revision`             | On the record that ends a rejection streak.                                                                                                                                                                                  |
| `required_scopes`                 | On a scope refusal (below).                                                                                                                                                                                                  |

The records are POSTed to `/internal/integration-calls` with the token of the run
that made the call (**Calling run** below; a batch holds one run's records), in
batches of 100 (the platform's cap), one POST at a time, each run's in the order
of its calls. A send is triggered every 2 s, at once for a streak-ending record,
on `POST /calls/flush`, and on `SIGTERM`.

Each drain awaits the queued POSTs. An attempt is capped at 3 s. A transport
error or a 5xx is retried once after a short jittered backoff; a `429` is not
retried. One drain deadline of 4 s covers the whole: past it the POST in flight
is aborted and the records still queued are dropped and counted in a log line.
That deadline and the sandbox backends' `SIGTERM` grace nest in
`@appstrate/core/sidecar-types`: 4 s < 5 s.

The run is `running`, so the tail is drained before the run leaves it: the platform calls `POST /calls/flush` (`flushCalls`, `sandbox-session.ts`, bounded at 4.5 s, best-effort, a lost sandbox not asked) in the loop's own terminal, after the outputs sweep and before the terminal is written, for a sandbox that has opened. A chat message does the same once its entries are stored (`endMessage`, `chat-messages/loop.ts`).

A run sharing the sandbox names itself on that request, which then waits for its records alone, sent first, and at its deadline drops no other run's (`drainRun`). The loop of a run that failed or timed out gets its terminal after its sandbox session closed, which flushes once more before stopping the sandbox (`SIGTERM` + grace).

The exception is a run whose terminal something else writes first (a cancel, the run watchdog, the platform stopping), and a chat message its person stops, which waits for no drain: the batch the sidecar sends after that is refused (`403 Run is not running`) and the calls it still holds, at most its last flush interval, are dropped.

Under Firecracker the host's stop is a `SendCtrlAltDel` that the guest supervisor turns into a stop of the sidecar (`routeStopToSupervisor`, `modules/firecracker/guest/supervisor.ts`), killing it after 6 s (`SIDECAR_STOP_GRACE_MS`, past the 5 s SIGTERM grace); where that routing is unavailable the VM ends at once and the records the sidecar still holds — at most its last flush interval — are lost. Each journal POST is bounded at 3 s, so a dead platform cannot hold a teardown past the grace.

`required_scopes` is set by `connectionCallJournal` on a `403` answered with the injected credential whose `WWW-Authenticate` is `insufficient_scope` naming scopes (the call sites hand it the response's header, whatever the path).

A record carrying `credential_revision` that does not land (non-2xx, network fault) re-arms the connection's pending streak (`streakNotEnded`), so the next success carries it again.

The reporter holds at most 500 records, queued or awaiting their POST, and the runs of the sandbox share them. A flush groups them by run, whatever the order the runs called in: at most 5 POSTs, plus one per further run, and never more than 5 for one run. One flush every 2 s is thus at most 150 POSTs a minute for a run, under the journal route's own per-run budget (`RUN_ROUTE_RATE_PER_MIN`, 200).

A runner flooding calls loses the overflow at the sidecar, logged with its count (`integration call journal full, records dropped`), not later batches to `429`s; while the queue is full, the records of the other runs are dropped with it. The platform bounds `method` and `host` at 2048 characters and stores them truncated to its columns.

The sidecar's call sites are two:

- the MITM listener, where `host` is the tunnel's authority as the runner
  addressed it;
- a local MCP server with no MITM listener (env or files delivery, or no
  credential), through `journalToolCalls` in `integrations-boot.ts`.

The second writes one row per `tools/call` it answers, with method `POST` and
`host` `null`, because the server's upstream requests go through a byte tunnel
the sidecar cannot read. Listing and the handshake reach no upstream and write
nothing.

Its `outcome` is `200` for any answer, a tool error or a JSON-RPC error
included, as an MCP operation over HTTP records its exchange's status. Otherwise
it is `upstream_timeout`, `upstream_unreachable`, or `cancelled` when its caller
stopped it.

Its `tool` holds two members. `name` is the upstream name, left out when
`observedToolNameSchema` refuses it, since one record out of bounds refuses its
batch. `error` says whether the server answered with a tool or JSON-RPC error,
and is left out when it gave no answer.

The listener's rows, one per upstream request, and no `tools/call` row, so nothing is counted twice. A run's `api_call` is journaled by the platform itself (`tool-sources/api-source.ts`).

Best-effort: a refused or failed POST is logged and its records dropped. Not journaled: the egress plane (no integration, no credential) and a connect run (no run row).

## Egress proxy

### Egress route

A run does not choose one. Its `api_call`s and its sandbox runner's forward proxy leave through the instance's `PROXY_URL`, or directly without one: "Upstream egress proxy" just below.

### Upstream egress proxy (`PROXY_URL`)

`PROXY_URL` is the instance's one egress route for runs: no organization, agent, schedule or run chooses another or skips it. The platform reads it from its own environment, never from the run, in two places. A platform run's `api_call`s leave through it (`instanceUpstreamProxy`, `apps/api/src/lib/instance-egress.ts`, handed to the credential proxy by `tool-sources/api-source.ts`). A sandbox's sidecar receives it as `PROXY_URL` (`sandbox-session.ts`, `apps/api/src/services/orchestrator/sidecar-env.ts`; under Firecracker it is brokered through MMDS, `apps/api/src/modules/firecracker/credential-split.ts`), where `parseSidecarEnv` (`sandbox/sidecar/env.ts`) parses it once at start. Both sides apply one rule, `parseUpstreamProxyUrl` (`@appstrate/afps-shared/upstream-proxy`), the platform in its env schema at boot (`packages/env/src/index.ts`):

| `PROXY_URL`                                                                                                                                  | Effect                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| absent, empty or whitespace                                                                                                                  | No upstream proxy. The SSRF gates, peer filtering, authorized-URI checks and credential injection run unchanged.                                        |
| `http://[user:pass@]host[:port]` (credentials percent-encoded, decoded into `Proxy-Authorization: Basic`)                                    | Every path the table below marks **governed** goes through it. The credentials cross to the proxy in clear, like the rest of the hop.                   |
| anything else: not a URL, `https://`, `socks*://`, port 0, a path, a query, a fragment, bad percent-encoding, a `:` in the decoded user name | The platform refuses to boot, naming the reason and never the value. A sidecar handed one refuses to start: `sidecar env invalid: PROXY_URL: <reason>`. |

Only `http://` is supported because the forward proxy speaks plain TCP to the upstream (absolute-form requests and `CONNECT`); TLS to the target runs inside the tunnel, but the hop to the proxy, `Proxy-Authorization` included, is cleartext. A failing upstream fails the request it carried and nothing retries it direct.

On a runner's forward proxy, connect refused or timed out, the upstream closing or not answering a `CONNECT` (30 s), a reply that is no HTTP status line and a `407` all answer the runner `502` (absolute-form and `CONNECT`): a `407` asks the sidecar, not the runner, for credentials. Another 4xx or 5xx refusing a `CONNECT` is relayed with its status; an absolute-form request gets the upstream's response as is.

The forward proxy has no bypass list: it refuses every internal address, the platform API included, before the upstream is asked, and every destination it admits leaves through the upstream.

On a chained request the sidecar resolves no name: it still applies its literal blocklist (blocked IP ranges, `localhost`, the container names; `isAllowedTarget`), but the upstream proxy resolves the target name, so the proxy, not the sidecar's resolve-and-pin, is the SSRF barrier for names on that path.

An `api_call` names the proxy in Bun's `fetch` `proxy` option, its credentials as a `Proxy-Authorization` header, never in a URL (`bunFetchProxy`, `apps/api/src/services/credential-proxy/core.ts`). The platform still resolves and checks the target (SSRF, `authorized_uris`); only the pin to the resolved address is dropped, the proxy resolving the name itself, and a host `EGRESS_ALLOW_INTERNAL_HOSTS` lists goes through the proxy too.

A call whose transport fails is refused with `upstream_unreachable` or `upstream_timeout`, its message naming the proxy's `host:port` (IPv6 bracketed), never its credentials. So is a `407` (`refusing407`): that is the one refusal Bun's `fetch` lets the platform tell from the target.

For an `https` target, another refusal of the `CONNECT` by the proxy (403, 502, 503) resolves like the target's own answer and reaches the agent as such. A `407` on the replay that follows a refreshed credential is a fault of the replay, like any other: the caller gets the original `401`.

An `api_call` is a `fetch` of the platform process, so that process's own proxy variables apply to it as Bun reads them (measured on 1.4.2): the call's `proxy` wins over `HTTP_PROXY` / `HTTPS_PROXY`, but a host listed in `NO_PROXY` leaves direct. An operator who sets both keeps the hosts runs call out of the platform's `NO_PROXY`.

**Which outbound paths `PROXY_URL` governs** (read from the code; "tested" names the test that drives the path through a witness proxy and counts the target's connections):

| Path                                                                                                                                                                                                                       | Governed                                                                                                                                                            | Where                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `@appstrate/sandbox` runner's HTTP (`network: "proxy"`, system packages only) through its forward proxy (absolute-form; anything honouring its `HTTP_PROXY`, Bash `curl` included)                                     | yes, tested                                                                                                                                                         | `sandbox/sidecar/forward-proxy.ts` (`handleRequest`), started by `integrations-boot.ts`; `test/forward-proxy.test.ts`, "PROXY_URL upstream (witness proxy)"                                                                                                                      |
| Its HTTPS / any `CONNECT` tunnel through the forward proxy                                                                                                                                                                 | yes, tested                                                                                                                                                         | `forward-proxy.ts` (`handleConnect`); same tests                                                                                                                                                                                                                                 |
| A platform run's `{ns}__api_call` and `{ns}__api_upload`                                                                                                                                                                   | yes, tested (HTTP and `CONNECT`)                                                                                                                                    | `apps/api/src/services/run-loop/tool-sources/api-source.ts` → `credential-proxy/core.ts` (Bun `fetch` `proxy` option); `apps/api/test/integration/services/credential-proxy-upstream-proxy.test.ts`                                                                              |
| The other local runners' egress: plain egress listener, TLS MITM listener, transparent listener                                                                                                                            | no: direct, resolve-and-pin per policy                                                                                                                              | `sandbox/sidecar/integration-egress-listener.ts`, `integration-mitm-listener.ts`, `integration-transparent-listener.ts`                                                                                                                                                          |
| Remote MCP servers (`source.kind: "remote"`) called in a run                                                                                                                                                               | no: the platform calls them, as its own environment decides                                                                                                         | `apps/api/src/services/credential-proxy/mcp-over-proxy.ts`                                                                                                                                                                                                                       |
| Model calls                                                                                                                                                                                                                | no: the platform process calls the provider, as its own environment decides                                                                                         | `apps/api/src/services/llm-proxy/core.ts`                                                                                                                                                                                                                                        |
| Sidecar to platform (credentials, call journal)                                                                                                                                                                            | no: internal                                                                                                                                                        | `sandbox/sidecar/call-reporter.ts`                                                                                                                                                                                                                                               |
| The rest of the platform process: OAuth flows and refresh, model tests and listings, webhooks, the credential proxy route (a remote runner's `api_call`, the MCP module's), remote MCP discovery and out-of-run tool calls | no: the platform process's own environment decides. Its `fetch` calls follow the standard `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` the operator sets there, if any | `packages/connect/src/oauth-egress.ts`, `apps/api/src/services/org-models.ts`, `apps/api/src/modules/webhooks/service.ts`, `apps/api/src/routes/credential-proxy.ts`, `apps/api/src/services/integration-discovery.ts`, `apps/api/src/services/credential-proxy/remote-tools.ts` |
| Firecracker                                                                                                                                                                                                                | same as the rows above: the guest runs the same sidecar                                                                                                             | `apps/api/src/modules/firecracker/`                                                                                                                                                                                                                                              |

`PROXY_URL` therefore does not govern the instance's whole network: it is the route of a platform run's `api_call`s and of its `@appstrate/sandbox` runner's forward-proxy traffic. Extending it to another transport is a decision of its own, with tests for that transport.

## The MCP wire

### The sidecar `/mcp` serves the platform only

It answers only the `Host` values `sandbox/sidecar/control-host.ts` accepts, behind the control token, and has one client: the platform's run loop (`apps/api/src/services/run-loop/sandbox-session.ts`, MCP 2026-07-28, `era: "modern"`), which reaches the run's local runner tools through it (`tool-sources/local-source.ts`). It is stateless and serves `POST` only; a 2025 `initialize` handshake is refused (`sandbox/sidecar/mcp.ts`).

It serves no `api_call`: that tool, `fromFile`, `responseMode.toFile` and `api_upload` are the platform's (`tool-sources/api-source.ts`, `packages/runner-pi/src/api-call-files.ts`). **Do not point a generic MCP client at this server.**

The platform's `api_call` result carries `content` and `_meta` only, no `structuredContent` (`tool-sources/api-source.ts`): clients that prefer `structuredContent` (Claude Code, VS Code) hand the model that and drop `content`. The rule: **anything the model must see lives in `content`.** `_meta` is for the runtime, and `structuredContent` is only ever a verbatim mirror of a `content` text block.

### Relayed tools on `/mcp`

- **Every tool, whichever run asks.** The sidecar serves every tool of its runners it can serve, and is never sent a selection (a `connectLogin` primitive alone stays out): several runs of one tree may share it (`docs/architecture/RUN_TREES.md`, "Shared sandbox"), each with its own. Which of them a run is given (its selection, `hidden_tools`, the space's blocks, approved definitions) is decided by the platform on the readiness report (`exposeReportedTools`, `apps/api/src/services/run-loop/tool-sources/exposure.ts`).

The report's bounds, 500 tools and 1 MiB per connection (`bound`, `sandbox/sidecar/integrations-readiness.ts`), therefore apply to everything a runner lists, in its order: a tool the agent selected that comes past them is not served, and is reported `listing_too_large`.

- **Calling run.** A run sharing the sandbox sends its own signed run token on each `/mcp` request (`x-appstrate-calling-run`, `SIDECAR_CALLING_RUN_HEADER`); without it the caller is the run the sandbox was started for. The header is read only behind the sidecar's own token, which no runner and no model holds, and has one use: the call's journal records are reported with it (`calling-run.ts`), so the platform judges the token itself.

The upstream requests a MITM listener sees name no `tools/call`, so a runner journaled there serves one run at a time (`runnerTurns`): calls of one run stay concurrent, those of another wait, and a request a server makes on its own between calls is journaled on the run served last, or on the sandbox's own run once that one has ended. A cancelled call ends its turn at once: what its server still sends upstream for it is journaled on the run served next. Only the attribution is affected.

- **One era.** Each POST is served by `serveModernPost` (`@appstrate/mcp-transport`, `sandbox/sidecar/mcp.ts`) on MCP 2026-07-28 alone, over the tools listed at that moment. Its one client, the platform's run loop, is pinned to it (`era: "modern"` in `apps/api/src/services/run-loop/sandbox-session.ts`, no probe). The server keeps no session and no standalone stream, so POST is the only verb: any other answers `405`. Relayed descriptors and results are served verbatim, an `outputSchema` whose root is not an object (SEP-2106) included.
- **A lone `structuredContent` is mirrored.** A result that carries a `structuredContent` and no `content` reaches the model as one text block holding its JSON (`mirrorStructuredContent`, `@appstrate/core/mcp-result`), applied by the run loop's Pi bridge (`mcpToolForwardFactory`, `@appstrate/runner-pi`, which the chat and the CLI share). The `structuredContent` itself is kept.
- **A definition the run cannot serve costs that tool.** Every upstream page is read by one rule (`readToolListPage`, `packages/mcp-transport/README.md`, "Tools"), whatever era the upstream speaks: an entry is kept only when it is a `Tool` as a 2026-07-28 client reads one, with an input schema the model can be given (`properties` an object, `required` an array of strings) and valid `x-mcp-header` declarations. A client that validates results (`listTools()`: the sidecar, the CLI, the chat) also excludes a tool whose `outputSchema` does not compile.

Relayed verbatim, an entry failing the client's `Tool` schema (a non-object `inputSchema` root, a numeric `title`, a string `readOnlyHint`, …) would make the platform's client refuse the whole list, an input schema JSON Schema does not allow (`properties: []`, `required: null`) could make the model provider refuse the whole request, and an uncompilable `outputSchema` every call of that tool. The platform's tool sync and its remote tool source read pages by the same rule, so the sync never proposes a tool a run on the platform then drops.

`McpHost` logs `tool_rejected` with the reason and a `detail` naming the member at fault in the sidecar's own log; a tool the agent selected by name is reported `invalid_definition` in the readiness report and recorded on the run (`recordRunObservedTools`), as the remote tool source does for its own (`exposeSpecTools`, `apps/api/src/services/run-loop/tool-sources/exposure.ts`). The `detail` is sanitised to one line: it stays in that log, never in the run log, the readiness report, `runs.metadata` or the prompt.

- **Limit.** On a remote server's 2026-07-28 connection, one entry whose `inputSchema` root is not `type: "object"` or whose `outputSchema` is not a JSON object fails the whole `tools/list` (`packages/mcp-transport/README.md`, "Tools"): the integration exposes nothing, its error naming the server's origin and the SDK's account of the entry at fault (`The MCP server at <origin> answered a malformed result: …`, `mcpServerFailure`, `apps/api/src/services/credential-proxy/mcp-over-proxy.ts`).

### MCP connect: one attempt

`createMcpHttpClient` (`packages/mcp-transport/src/client.ts`) connects once and never retries; a caller that wants another attempt makes it. The platform's hop to the sidecar does not need one: it pins the era (`era: "modern"`) and waits for the sidecar's `GET /health` first (`apps/api/src/services/run-loop/sandbox-session.ts`). Without a pinned era, an endpoint remembered as legacy connects with `initialize`; only a 4xx refusing the request itself, other than an auth refusal or a busy `408`/`429` (`BUSY_4XX`), drops that verdict and probes the era again.

### Reserved `_meta` vocabulary (`dev.appstrate/*`)

All first-party MCP `_meta` keys are reverse-DNS namespaced under `dev.appstrate/` (AFPS §2.2 / Appendix B). They split into two surfaces — tool-**descriptor** markers (stamped on `tools/list` entries) and tool-**result** keys (carried on `CallToolResult._meta`). Every key name below is verified against its code constant; the constant is the source of truth.

**Tool-descriptor marker** (`packages/mcp-transport/src/tool-meta.ts`) — one key, reserved for the platform.

`sanitiseToolDescriptor` strips it from every untrusted descriptor (`isToolMarkerMetaKey`, `packages/mcp-transport/src/sanitize.ts`), so a third-party server cannot claim another integration's identity, and it never enters a tool's definition fingerprint.

- `dev.appstrate/integration` (`TOOL_INTEGRATION_META_KEY`) — stamped on **every** descriptor exposed to a run, trusted or not (`withToolIntegration`, `packages/mcp-transport/src/tool-exposure.ts`, through `exposeTool`: by `McpHost` for local runners, by the platform's tool sources, `apps/api/src/services/run-loop/tool-sources/exposure.ts`, and by the CLI's remote integrations), and carries `{ id, tool, title? }` (`ToolIntegration`): the integration's package id, the tool's name on its server, and the server's `title` (else `annotations.title`) when it gives one. Name and title are sanitised and bounded like the descriptor's own text.

The runner reads it (`readToolIntegration`) when it registers the Pi tool, and the tool call part of the run's transcript carries a `presentation` naming the integration and the tool (the source's own when it gives one, else built from this marker), so the run journal names them without parsing the exposed `{ns}__{tool}` name, which is normalised, truncated, suffixed (`_2`) on a namespace collision and hashed on a name collision.

**Tool-result keys** (`packages/mcp-transport/src/upstream-meta.ts`):

- `dev.appstrate/upstream` (`UPSTREAM_META_KEY`) — set by the platform's `api_call` tool source (`tool-sources/api-source.ts`), read by `readUpstreamMeta()` (`packages/runner-pi/src/api-call-files.ts`). Carries `{ status, headers, truncated? }`. **MUST be present on every `api_call` `CallToolResult` that holds the body** (one written to a file answers its descriptor instead) — `readUpstreamMeta()` throws on a missing payload. `headers` is re-filtered through `UPSTREAM_HEADER_ALLOWLIST` on parse.
- `dev.appstrate/relayed` — set to `true` by `markRelayedResult` on a third-party result the platform relays as is (a remote MCP server's own result, through `call_integration_tool`), and in a chat message on what a tool of an integration returned (`finishIntegrationResult`, `packages/runner-pi/src/platform-result.ts`; read with `isRelayedResult`), so a client that trusts the platform's own payloads trusts none of it.

A failed `api_call` carries no result key: the platform's tool source throws `<code>: <message>`, and the CLI path (`--integrations=local`, `packages/runner-pi/src/api-call-bridge.ts`) leads the thrown error with `[api_call status=0 code=<code>]` (`apiCallStatusLine`). A third-party result relayed outside a run loses every reserved `_meta` key, the `dev.appstrate/` ones and MCP's own, on the result and on each content block (`stripReservedResultMeta`, `sanitize.ts`).

Not to be confused with the **manifest-side** `_meta` vendor extensions in the same namespace (`dev.appstrate/api`, `dev.appstrate/mcp-server` — the local server's runtime override, on the integration manifest, `dev.appstrate/workspace`, `dev.appstrate/platform`) — those live in AFPS package manifests, not on the MCP wire; see `docs/architecture/INTEGRATIONS_RUNTIME.md` and the AFPS spec.

`dev.appstrate/platform` (`PLATFORM_META_KEY`, `@appstrate/core/integration`) binds an integration to the runtime: the platform serves its tools in-process from its run MCP handlers (`apps/api/src/services/run-loop/tool-sources/platform-source.ts`) instead of the manifest's URL. Where it is legal and who may declare it: `docs/architecture/INTEGRATIONS_RUNTIME.md`, "remote HTTP MCP support", "Bound to the runtime".

Per the MCP spec, clients ignore unknown `_meta` keys — adding a key to this vocabulary is wire-compatible; renaming one breaks the contract between the platform and the sidecar image.

### Local integration bundle

A `source.kind: "local"` integration carries its server payload in its own archive. The sidecar fetches it with `GET <platform>/internal/integration-bundle/:scope/:name?version=…` (Bearer run-token; `?version=` is omitted for a system integration, served from the boot registry, and for a run frozen on its draft), extracts it, and spawns `server.entry_point` relative to the archive root. The bundle is fetched by `spec.integrationId`, and `spec.manifest.server.version` is the integration version the run froze; the platform renders the literal `mcp_config.env` into the spawn env itself, so the sidecar never reads `mcp_config`.

## What a run carries outside the sidecar

The sidecar has no part in these three; the platform does them.

### Prompt building

`renderPlatformPrompt()` (in `@appstrate/afps-runtime`) returns `{ systemPrompt, task }`: the system prompt holds the platform's instructions and the run's environment (workspace, skills, integrations, deliverables, output format), the task holds the run's data (Launch, User Input, Files, Checkpoint, Pinned Slots, Memory, Reported History, Message) then the raw `prompt.md`, last; a run that continues another is told only what its conversation does not hold (`RUN_TREES.md`, "Continuing a run").

The task is the first user message; the system prompt is never sent as one. No Handlebars. Memory archive and run history are NOT rendered as prompt sections — they are exposed as MCP tools (`recall_memory`, `run_history`) whose descriptions self-document the capability.

### Output validation

If `output.schema` exists, the run loop's runner injects the `output` tool (`buildOutputExtension` in `packages/runner-pi/src/harness-tools.ts`, registered by `PiRunner` from its `outputSchema` option; the sidecar does not host it) with the schema as its input schema — the model sees the exact JSON Schema in the tool definition and the call is AJV-validated in the platform process. At ingestion, AJV re-validates the result against `output.schema` (replace-on-emit semantics). On mismatch, the run is marked **failed** (no silent warning).

### Unified memory surface

A single `package_persistence` table (Drizzle) with `(actor_type, actor_id)` scope (`member` / `end_user` / `shared`) and two orthogonal attributes `(key, pinned)` covering 3 quadrants: archive (key=null, pinned=false — written via the `note(content)` tool, replaced or deleted via `edit_note`, read via the `recall_memory` tool), pinned memo (key=null, pinned=true), and pinned named slot (key=`<string>`, pinned=true — written via the `pin(key, content)` tool, read by the prompt builder).

`note`, `edit_note`, `pin` and `recall_memory` are tools of the `@appstrate/platform` integration, served by the platform's run MCP server (`apps/api/src/services/run-tools-mcp.ts`), which writes at call time; the finalize body carries no memory. `pin("checkpoint", …)` also writes `runs.checkpoint`, the per-run snapshot the `run_history` tool returns. Permissions are `persistence:read|delete`.

REST surface: `GET /api/agents/{scope}/{name}/persistence?kind=pinned|memory` (list/aggregator), `DELETE …/persistence?kind=…` (bulk), and `DELETE …/persistence/memories/:id` + `DELETE …/persistence/pinned/:id` (per-row).

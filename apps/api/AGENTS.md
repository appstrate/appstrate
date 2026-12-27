# Backend (`@appstrate/api`)

Conventions for `apps/api`. Root guide: `../../AGENTS.md`. Module authoring: `src/modules/README.md`.
Permissions and package rights: `../../docs/architecture/RBAC_PERMISSIONS_SPEC.md` (the "RBAC spec"
below). Spaces, connections and OAuth clients: `../../docs/architecture/SPACES.md`.

## Tenancy and reach

- **Multi-tenant**: every DB query filters by `orgId`; space-scoped resources (agents, runs,
  schedules, end-users, api-keys, notifications, packages, files, uploads) also by `spaceId`.
  Org roles are `owner`/`admin`/`member`/`guest`. In a space the caller holds a space role from
  `space_members`: a preset `admin`/`builder`/`operator`/`runner`/`viewer`, or an org-defined
  `space_roles` bundle.
- **Three rows do not follow the `spaceId` rule**:
  - `integration_connections`: `org_id` NOT NULL, `space_id` nullable (NULL = org-scoped). Where a
    row binds is the predicate of `services/connection-reach.ts`, never a bare `space_id` filter.
  - `integration_oauth_clients`: no home of its own. It reaches its integration's home, plus its
    team axis or chosen spaces. Read a space's clients with `clientReachesSpaceSql`
    (`services/oauth-client-reach.ts`), never a space column.
  - `webhooks`: org-level or space-level (see Webhooks below; `../../SECURITY.md`, Layer 6).
- **"Does X reach space S" has one rule**, `services/space-reach.ts`, shared by package offers,
  OAuth clients and connections (SPACES "Connections", RBAC spec §6.10).
  - `all_team_spaces` is computed at read time (`sharedInto`), never copied into share rows.
    `materializeTeamAxis` writes them only when the platform takes the axis off an owner who lost
    the right to hold it.
  - Each subject's whole access is one `PUT …/access` (OAuth clients have no item door). The three
    setters read and write one `ReachAccess` shape (`access`, never spread axes), each under its own
    lock order.
  - The team axis stands alone: `all_team_spaces: true` with a non-empty `space_ids` is a 400 on
    `space_ids` (`lib/reach-axes.ts`), and turning it on clears the chosen spaces in the same
    transaction.
  - Adding or removing a team space the axis covers, one item at a time, is
    `409 space_covered_by_axis`.
  - The three doors share one audit recorder: `<prefix>.access_changed` under the home (a client's
    under its integration's home), then `<prefix>.space_entered` / `space_left` in each space; item
    doors record the same pair. Only the platform's own withdrawals of a connection share write
    `integration.connection.share_removed`, with a `reason`.
- **A space's default OAuth client is resolved at read time** (`resolveSpaceDefault`,
  `services/oauth-client-defaults.ts`), never stored for it by a writer. Chain and enforcement:
  SPACES "Connections".
- **Narrowing reach has side effects** (`forgetConnectionsInSpaces`): in a space a client or a
  connection leaves, other actors' schedules naming an affected connection are disabled. Where its
  owner loses it there too (always, for a client), so are the owner's, and it leaves their pins.
  Widening back restores none of that.
- **One lock order** for every writer of packages, clients, governance, spaces and connections,
  stated in the header of `services/oauth-clients.ts`. Read it before adding a writer.

## Code conventions

- **Service layer**: functions, no classes. `services/state/` (runs, notifications,
  package-persistence) is the central data-access layer. Drizzle via
  `import { db } from "@appstrate/db/client"` plus `@appstrate/db/schema`.
- **Request pipeline** (`index.ts`, `lib/auth-pipeline.ts`), in order:
  1. error handler, Request-Id, telemetry, access log, client IP (`TRUST_PROXY`), CORS, NUL in the URL
     (`middleware/storable-url.ts`), body limit
  2. boot gate, `/health`, OpenAPI docs, `/llms.txt`, file preview, shutdown gate
  3. `/api/auth/bootstrap`, the `Origin` check of a cookie request to `/api/mcp/o/*`
     (`middleware/mcp-origin.ts`), Better Auth (`/api/auth/*`)
  4. authentication: module strategies, API key `apst_`, cookie; `Appstrate-User` under an API
     key only
  5. **view-as transport guard** (`viewAsTransportGuard`, `lib/view-as.ts`): `X-View-As` on
     anything but a session or a `deferOrgResolution` token is `400 view_as_unsupported`
  6. **realm guard** (`requirePlatformRealm`): rejects OIDC end-user sessions on platform routes
  7. resource audience, confinement of the space-pinned MCP endpoint, org context (`X-Org-Id`)
  8. permission resolution (`resolveViewAs` first: every `permissions` write reads the persona)
  9. space context (`X-Space-Id`), API version (`Appstrate-Version`), `idempotencyGuard()`
  10. core routers (per-route `rateLimit()` / `idempotency()`), then one router per module

  `/api/orgs/:orgId/*` carries the org in the path and skips `requireOrgContext`.
  `ORG_PATH_MIDDLEWARE` (`middleware/org-path-context.ts`) gives those routes their org role,
  ceiling and principal grants, ahead of the orgs router and of every module router.

- **Platform config**: `buildAppConfig()` runs once at boot and is injected into `index.html` as
  `window.__APP_CONFIG__`. `googleAuth`/`githubAuth`/`microsoftAuth`/`smtp` derive from env
  presence; `modelCompaction` from `MODEL_COMPACTION_ENABLED`; `localIntegrations` from a
  configured sandbox backend (`SANDBOX_ADAPTER`). A
  local-source integration, `@appstrate/sandbox` included, needs a sandbox: without one the SPA
  labels it « indisponible ici » and the launch refuses the run.
- **External modules**: npm specifiers appended to `MODULES`. Declared but not installed = boot
  crash.
- **Cost tracking**: `runs.cost` is the sum of the `llm_usage` ledger, read through
  `computeRunSpend` only (`services/state/runs.ts`). See `../../docs/architecture/RUN_COST.md`.
- **Caching**: one primitive, `createCache` (`@appstrate/core/cache`): read-through
  `get(key, loader)` with request coalescing, TTL and entry cap; `invalidate`/`clear` reach every
  replica over Postgres NOTIFY (`lib/cache-bus.ts`).
  - No shared L2 store: values are single-row reads, and some carry decrypted credentials.
  - Never a hand-rolled `Map` with an expiry. Never cache a security gate: the oidc SSO flag reads
    fresh, only the `api_version` pin is cached (`services/org-settings-cache.ts`).
  - Tests: `setCacheClock()` advances every TTL; `truncateAll()` runs `clearAllCachesLocally()`.
- **Hono context** (`c.get`): `user`, `endUser`, `orgId`, `orgSlug`, `orgRole`, `orgPermissions`,
  `scopeCeiling`, `permissions`, `principalKind`, `authMethod`, `credential` (what the signals that
  end a stream name), `apiKeyId`, `credentialSpaceId` / `credentialSpaceIds` (a space-bound
  credential), `spaceId`, `space`, `spaceRole`, `viewAs`, `apiVersion`, `package` (NOT `agent`;
  set by `requireAgent` / `requireAgentOrInlineRun`), `run`, `requestId`, `sessionRealm`.

## Guards and permissions

- **RBAC is `requirePermission(resource, action)`** (`middleware/require-permission.ts`). There is
  **no** `requireAdmin()` / `requireOwner()` / `requireOrgRole()`.
- **Levels**: every permission is org-level OR space-level (`CORE_RESOURCE_LEVELS`,
  `@appstrate/core/permissions`), so a space-level guard never passes on a route that entered no
  space.
  - `requireSpaceContext()` (`middleware/space-context.ts`) takes `X-Space-Id` or the API key's
    space, checks it belongs to the org, resolves the caller's role there and rewrites `permissions` to
    `ceiling(orgPermissions ∪ spacePermissions)`. No role: `403 not_a_space_member`, or 404 for a
    `private` space.
  - A router outside `SPACE_SCOPED_PREFIXES` that needs a space calls `applySpacePermissions`
    (modules: `enterSpaceContext`).
  - Under API-key auth the principal is the key's **creator**, with the key's `scopes` as ceiling.
- **Package guards** (`middleware/guards.ts`):
  - `requireAgent()`: loads the package by the placement rule (`isPackageReadableInSpace`) from
    `:scope`/`:name`, or from the id its argument gives (the Responses API names it in the body).
    One refusal: the opaque `404 agent_not_found`. Every agent route mounts it except the
    persistence read, which mounts `requireAgentOrInlineRun()` (also admits an inline run's shadow
    when the caller may read a run of it here).
  - `requireActiveAgent()`: placed AND active here; switched off is
    `404 agent_not_active_in_space`, not placed the same `agent_not_found`. Mounted behind
    `requireAgent()` by the five agent execution doors only: `POST …/run` (a rerun is
    `rerun_from` in its body), `POST /api/responses`, `POST /api/runs/{id}/answer`,
    `POST …/schedules`, `GET …/bundle`. A conformance test reads that list from its
    `isActiveAgentGate` marker.
  - `requirePackageInOrg()`: the WHOLE authorization of a package mutation
    (`assertPackageMutationAccess`, `lib/package-access.ts`): the type's `write`/`delete` in the
    package's home space. Add no `requirePermission(resource, "write")` beside it. Only routes that
    act on a placement keep one.
  - `apiKeyOrgScopeGuard` / `pinnedSpaceScopeGuard`: stop an API key leaving its org, and a
    space-pinned credential leaving its space, through path params.
- **Three kinds of package door** (RBAC spec §6.8, §6.9):
  - CONTENT (detail, versions, files, download, fork source, org-level settings):
    `requirePackageContentRead` or `requireForkSourceRead`, behind `requireCeiling` /
    `requireAnyCeiling`. It asks `<type>:read` where the package is placed, not in the request's
    space.
  - PLACEMENT (`requireAgent()`, space-package, library and served-skill routes,
    `GET /api/integrations/{packageId}`): acts on the placement in the request's space.
  - EXECUTION: adds `requireActiveAgent()`. `POST /api/runs/remote`, a child run (`start_run`) and
    the scheduler tick ask the same verdict (`agentExecutionBlock`) with no middleware.
- **One rule per resource, whatever the door**. Every operation of the MCP catalog is also
  reachable through `invoke_operation`, dispatched in-process, with every kind of credential:
  session, CLI and MCP instance tokens, the bearer of a run or a chat message, API keys, third-party OAuth clients,
  end-user tokens. A few paths are left out (`isExcludedOperation`, `modules/mcp/catalog.ts`); the
  credential proxy is one: `call_integration_tool` re-enters it for an external client, and it refuses
  the bearer of a run or a chat message. So:
  - A dedicated tool or route is never a boundary on its own.
  - Before designing access, read RBAC spec §7 (`principalKind`, `scopeCeiling`, org binding per
    credential; an MCP instance token is the `user` principal, not a delegate).
  - List the doors × credentials that reach the resource, and put the rule in the service,
    computed from the caller, so every door calls one function and none restates it.
  - Test with a message's bearer (`test/helpers/message-headers.ts`) AND a real minted MCP instance token, not only a session.
  - Worked example: `services/credential-proxy/access.ts` (`authorizeProxyCall` for a run,
    `reachOutsideRun` outside one).
- **Model credentials**: who pays a model call is `requestPayerUserId(c)`
  (`services/model-providers/credential-chain.ts`; `null` = no personal credential pays), computed
  once at each door and passed down. A run served by its payer's own connection records them as
  `runs.payer_user_id` at launch, and later doors compare against that. Rules:
  `../../docs/architecture/MODEL_ALIASES.md`, "Who pays".

## Requests and responses

- **Validation (Zod)**: Zod 4 (`z.url()`, not `z.string().url()`; `z.uuid()`).
  - Read every JSON body with `readJsonBody(c, schema)` (`@appstrate/core/request-body`), never
    `c.req.json()` plus a cast, which turns bad bodies into 500s. Refusals are 400 with RFC 9457
    `errors[]`. Pass `{ allowEmpty: true }` only when an empty body means "no changes".
  - PostgreSQL stores neither a NUL nor an unpaired surrogate. `readJsonBody` refuses a body field
    holding one, naming it: right for an id, a URL or a secret. A free-text field (name, label,
    prompt, JSON the caller owns) opens its schema with `.overwrite(toPgSafe)`
    (`@appstrate/db/pg-safe`), which replaces them. A top-level field the route relays, or stores
    as file bytes, goes in `asReceived`.
  - Body schemas are `.strict()`: an unknown field is a 400. Name them `{concept}Schema` /
    `{Concept}`.
  - Read JSONB with safe narrowing (`null` / `typeof` / `Array.isArray`), not `as`.
  - Lists: `parseListPagination(c, { defaultLimit, maxLimit? })`, keyset `parseListLimit`
    (`@appstrate/core/list-query`): absent = default, invalid = 400 naming the parameter.
  - Reference: `routes/models.ts`, `modules/webhooks/routes.ts`, `routes/organizations.ts`.
- **Validation (AJV)**: `validateAgainstSchema()` / `validateInput()` / `validateOutput()` for
  dynamic manifest schemas only. `coerceTypes: true`, extra fields allowed. To judge a value
  without coercion: `compileCached(schema, { coerceTypes: false })`, never an Ajv instance of your own.
- **PUT replaces, PATCH merges** (RFC 9110 §9.3.4). A `PUT` body is the complete writable state:
  an absent field has one fixed meaning, whatever is stored. A body where absent means "leave as
  stored" goes on `PATCH`: absent = unchanged, `null` = clear (nullable fields only). Never serve
  one shape on both verbs.
- **Optimistic concurrency is `ETag` + `If-Match`** (`lib/conditional-request.ts`), the only
  client-facing mechanism: no version field in a body. `setEtag` stamps the tag;
  `assertIfMatch(c, current, { required? })` answers `412 precondition_failed` with the current
  `ETag`, or `428 precondition_required` when a mandatory header is absent.
  - Package draft save REQUIRES it and checks inside the draft lock (`mutatePackageDraftFiles`'s
    `assertVersion`). The version is `packages.lock_version`, never on the wire. Publish and
    restore take it optionally.
  - Schedules: `GET`/`POST`/`PATCH` stamp an `ETag` from `updated_at`, and `If-Match` on `PATCH`
    is optional. The server also compare-and-sets on the `updated_at` it read
    (`updateSchedule`, `services/scheduler.ts`): `409 schedule_modified_concurrently`. No held
    lock: PGlite's single connection would deadlock.
  - A write leaving a schedule armed re-checks the pins and defaults it judged, under
    `lockIntegrationGovernance`: `409 schedule_governance_changed`
    (`services/schedule-connections.ts`). Readers take a `DbOrTx` so this works on PGlite. A removed
    pin, default or connection disables what it leaves unnamed in its own transaction
    (`../../docs/architecture/INTEGRATIONS_RUNTIME.md`).
  - Every write of a schedule's governed state bumps `updated_at`; a fire's `last_run_at` /
    `next_run_at` does not. A fire disabling its own schedule compares the same stamp.
  - Every other resource is last-write-wins.
- **Rate limiting**: Redis-backed `rate-limiter-flexible`, keyed `method:path:identity` (user id or
  `apikey:{id}`), by IP on public routes; IETF `RateLimit` headers. Run launch 20/min per agent,
  shared by `POST …/run`, `POST /api/responses` and `POST /api/runs/{id}/answer`
  (`rateLimitAgentLaunch`); package import 10/min; schedule creation 10/min; run transcript 120/min.
- **Error handling**: RFC 9457 `application/problem+json`, except where a protocol fixes the shape:
  Better Auth (`/api/auth/*`), MCP transport errors (JSON-RPC), the LLM proxy (the provider's
  shape), `/api/responses*` (OpenAI's `{ error }` envelope with the platform's code, rendered by
  `errorHandler` for middleware refusals too, `../../docs/architecture/RESPONSES_API.md`), the OIDC
  and `/activate` HTML pages, and the `/health` 503. `ApiError` factories: `invalidRequest`, `unauthorized`, `forbidden`, `notFound`,
  `conflict`, `gone`, `internalError`, `systemEntityForbidden`. `Request-Id` (`req_`) on all
  responses.
- **SSE + API key**: SSE endpoints accept `?token=apst_…` (`EventSource` cannot send headers);
  cookies still work.

## Packages and runs

- **Package versioning**: semver (`package-versions.ts`, `package-version-deps.ts`,
  `package-storage.ts`; tables `packageVersions`, `packageDistTags`, `packageVersionDependencies`).
  Forward-only (`validateForwardVersion`, `@appstrate/core/version-policy`). Resolution: exact,
  dist-tag, semver range (`resolveVersionFromCatalog`). Integrity: SHA256 SRI
  (`@appstrate/core/integrity`).
- **Package types**: `agent`, `skill`, `integration`. A local MCP server is not a type: its
  integration declares it inline (`source.server`) and ships it in its archive.
  - `output` and `publish_file` are harness tools of `PiRunner`
    (`packages/runner-pi/src/harness-tools.ts`). `output` exists when the agent declares an
    `output.schema`; `publish_file` on every run, with a workspace `path` only when there is a
    workspace (`services/run-loop/run-file-publisher.ts`).
  - `log`, `note`, `edit_note`, `pin`, `recall_memory`, `run_history`, `run_context`, `notify`,
    `start_run`, `cancel_run`, and `propose_settings` for a personal assistant, are tools of the
    `@appstrate/platform` system integration, declared like any other
    (`services/run-tools-mcp.ts`). `start_run` / `cancel_run` work only on a loop this platform
    hosts; a child's end reaches its parent's loop through `PiRunner`'s `childRuns` port
    (`packages/runner-pi/src/child-runs.ts`, `../../docs/architecture/RUN_TREES.md`). `ask_user`, of the
    same integration, is served by the loop itself to a run whose agent selects it by name, a chat
    message included, and ends it `input_required` (`services/run-question.ts`). Who may answer it,
    once, at every door that continues a run: `services/run-answer.ts`.
  - Outbound third-party API access goes through integrations only.
- **Personal assistant** (`spaces.assistant_package_id`, `services/assistant/`): an agent only its
  owner changes, from the dashboard. A new write that names an agent, or a skill it loads, takes an
  `AgentWriter` and calls `assertAssistantWrite` in the service; the list of writes, and the test
  that proves it: `../../docs/architecture/ASSISTANT.md`.
- **System agents**: system and local agents all live in the DB. System ones are loaded from the
  `system-packages/` archives at boot with `orgId: null` (`syncSystemPackagesToDb`).
- **Space packages** (`space_packages`). ONE row = the package is placed in that space, and its
  `enabled` (NOT NULL, no default) is the space's switch. The row also holds the per-space
  `input_settings` (written only by `PUT /api/agents/{scope}/{name}/input-settings`), model,
  generation and run size (each inheriting the organization's level, SPACES "Model") and
  `shared_by`. Full model: RBAC spec §6.8 to §6.10.
  - **Placed here** = system, or home here, or an offer reaches here, or an own row here that is not
    `placed_by_offer` (`placedSql` / `placementRowJoin`, `services/package-activation.ts`).
  - **Active here** = the row's `enabled`; with no row, the deployment default or a reaching offer.
    It is stated twice only: `activeHereSql()` (queries) and `isActiveHere(pkg, row)` (rows).
    `agentExecutionBlock` (`lib/package-access.ts`) adds the placement. Never restate either.
  - **Rights come from spaces**: the role where placed decides use, the role in the home decides
    edit. A placement never grants edit.
  - **One writer creates a row outside the home**: `placePackage` (`services/space-packages.ts`).
  - **One function deletes rows**: `withdrawPlacementPairs` (`services/package-placement.ts`),
    which also disables the package's schedules there (`package_removed`).
  - **Activation** is `POST` / `DELETE /api/spaces/{id}/packages…`; the placement `PATCH` takes
    `modelId` / `generation` / `run_size` and never activates.
  - **Access** to all team spaces or chosen ones is `PUT /api/packages/{scope}/{name}/access`. A
    personal space takes no share and no offer: its reach is derived at read time.
  - An **index** lists what is active in a space; the **library** lists what is placed there.
  - Outside its home a package runs its latest published version; `version=draft` needs
    `<type>:write` (`403 draft_not_writable`).

## Process lifecycle

- **Boot** (`lib/boot.ts`): the port binds after `bootCritical()`; `bootServing()` then opens the
  boot gate (`markServerReady`). Run launches answer `503 run_capacity_starting` until
  `bootRunCapacity()` (orphan pass, first runtime `initialize()`) calls `markRunCapacityReady()`.
  - The refusal is `assertRunCapacityReady()` in the services, not a route guard, so it covers
    every door that starts a workload: agent run, inline run, child run, connect-login sidecar,
    scheduler.
  - `POST /api/runs/remote` is not gated: it starts no server workload, and its fresh heartbeat
    keeps it out of the orphan pass.
  - "Ready" means the boot pass is done, not that the runtime is healthy: meanwhile `/health`
    answers 200 `degraded`.
- **Graceful shutdown** (`lib/shutdown.ts`):
  1. The shutdown gate drains: a mutating request gets `503 shutting_down`, except on run-scoped
     paths (`isRunScopedPath`: `/internal/*` and a remote run's sink routes), each of which
     authenticates its run itself.
  2. The run gate closes; periodic jobs (`lib/periodic-job.ts`: one declaration, one registry) and
     the scheduler stop.
  3. One 30 s window for what is in flight: runs, then open LLM-proxy streams and their usage rows
     (`drainProxyMetering`), and the jobs' passes.
  4. Every run this process still hosts or queues is finalised `failed`
     (`PLATFORM_STOPPED_RUN_ERROR`), then the sandbox backend stops (`finalizeHostedRunsOnStop`,
     10 s cap).
  5. The gate closes on every mutating request, then the usage retry worker, pending audit inserts
     (`trackAudit` / `drainAudits`, 5 s cap: the MCP router does not await them), modules, DB, exit.

## Headless Developer Platform

Headless API for embedding agents. Patterns mirror Stripe.

- **Spaces** (`spaces`, prefix `spc_`): each org has a default (`isDefault: true`). API keys are
  scoped to one space. Routes `/api/spaces`.
- **End-users** (`end_users`, prefix `eu_`): external users of a space, not Better Auth users.
  Routes `/api/end-users`. Fields: `externalId` (unique per space), `metadata` (JSONB, 50 keys at
  most), `email`, `name`.
- **`Appstrate-User` header**: impersonates an `eu_` end-user. API-key auth only (400 on cookie);
  the end-user must belong to the key's space. Each impersonation is logged.
- **Webhooks** (`webhooks`, prefix `wh_`; `webhook_deliveries`):
  - Org-level or space-level: a CHECK ties `space_id` to `level`
    (`packages/db/src/schema/webhooks.ts`).
  - `/api/webhooks` is deliberately not in `SPACE_SCOPED_PREFIXES`: the module checks an explicit
    `spaceId` against the org itself (`assertSpaceBelongsToOrg`).
  - Standard Webhooks signature (HMAC-SHA256), BullMQ delivery, 8 attempts with backoff; a DNS miss
    is final from attempt 3; `test.ping` is one real signed attempt. SSRF protection on URLs.
  - Events `run.started`/`success`/`input_required` (with its `questions`)/`failed`/`timeout`/
    `cancelled`/`connection_missing` (a blocking
    refusal only) and `credential.needs_reconnection`: `../../docs/site/features/webhooks.mdx`.
- **API versioning**: header `Appstrate-Version` (request override, echoed back), org pin
  `settings.api_version`. One version exists and it gates no behaviour; what a second one needs is
  in `lib/api-versions.ts`.
- **Idempotency** (`middleware/idempotency.ts`): `Idempotency-Key` on the `POST` routes that mount
  `idempotency()`; any other mutating route refuses the header.
  - Redis, 24 h, SHA-256 body hash, keyed to the caller (auth method, API key or OAuth client,
    actor): another principal reusing a key is a fresh request.
  - `409` while in progress, `422` on a different request, `Idempotent-Replayed: true` on replay.
    Only a 2xx is stored; a refusal or failure releases the key.
  - `/api/credential-proxy/proxy` relays the header upstream and de-duplicates nothing
    (`relayIdempotencyKey`).

## API Reference

**The OpenAPI 3.1 spec is the single source of truth for every endpoint** (schemas, auth, errors,
SSE formats). When working on a route, read its file in `src/openapi/paths/`.

- **Source**: `src/openapi/`, assembled at build time. Modules contribute through
  `AppstrateModule.openApiPaths()`.
- **Live**: `GET /api/openapi.json`, `GET /api/docs` (Swagger UI), both public.
- **Validation**: `bun run verify:openapi` (coverage, structure, lint, Zod↔spec bodies, Code ⊆
  Spec): every registered endpoint is documented and the reverse. There is no ADR directory;
  `scripts/verify-openapi.ts` is the authority.
- **Extensible code lists**: a response value set meant to grow (a warning code, a verdict status)
  uses `extensibleEnum()` (`src/openapi/extensible-enum.ts`), so `detect:breaking` reads a new value
  as an addition. A request enum, a discriminator or a lifecycle state stays a closed `enum`.
  `verify:openapi` §6c refuses a closed `enum` on a response list item's `code`. The SPA types and
  the test response validator still treat the listed values as closed.
- **Context refusals are added centrally** (`withContextResponses`): every operation that declares
  none gets `401` unless `security: []`, the org-context `400` and `403` if it takes `X-Org-Id`,
  and the space-context `404` if it takes `X-Space-Id`. Refusals raised before any operation are in
  `src/openapi/request-level-problems.ts`.
- **Statuses are held twice**: `verify:openapi` §5c reads each route's guards, helpers and throws
  (`STATUS_SIGNALS`), and the test app fails an exchange that leaves the contract
  (`test/helpers/response-validation.ts`).

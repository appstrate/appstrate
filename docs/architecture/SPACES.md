# Spaces

A **space** is the org-scoped container everything else hangs off. It holds the agents, skills and
integrations placed in it, the runs those agents produce, the schedules that launch them, the
end-users they act for, and the API keys that reach them. An organization is the billing and
membership boundary; a space is the **scoping** boundary inside it. Every space-scoped request
resolves exactly one space before a route handler sees it.

In the product, **Users / Utilisateurs** names everyone in the organization, guests included.
**Members / Membres** names those who can access a space, explicitly or implicitly. The organization
role `member` is displayed as **Standard user / Utilisateur standard**. Identifiers such as
`org_members` and `space_members` keep their names; the terminology is in
`RBAC_PERMISSIONS_SPEC.md`.

Core code:

- `apps/api/src/routes/spaces.ts` (routes) and `apps/api/src/services/spaces.ts` (service)
- `apps/api/src/middleware/space-context.ts` (per-request resolution)
- `packages/db/src/ids.ts` (id shape) and `apps/api/src/lib/ids.ts` (its assertion)
- `packages/db/src/schema/spaces.ts` (schema)

## Model

```
Organization ──┬── space_roles (org-defined permission bundles)
               ├── Integrations (org-scoped connections, space_id NULL)
               ├── Space ──┬── space_members (explicit role per user)
               │           ├── Agents (via space_packages)
               │           ├── Runs ── Files
               │           ├── Schedules
               │           ├── Integrations (space-scoped connections, the OAuth clients reaching here, pins, defaults)
               │           ├── End-users
               │           ├── API keys
               │           ├── Webhooks (level = "space")
               │           └── Notifications
               ├── Space … (one org, N team spaces, exactly one default)
               └── Personal space … (one per member, `owner_user_id` set)
```

A space is also the **unit of access**. Who reaches it is answered by `spaces.visibility` (`open` /
`closed` / `private`), `spaces.default_role` and the `space_members` row for `(space, user)`: a
preset (`admin` / `builder` / `operator` / `runner` / `viewer`) or one of the organization's
`space_roles` bundles. Owners and admins reach every team space by org role and are never rows. A
**personal** space is the exception and answers to its owner alone ([Personal
spaces](#personal-spaces)). The resolver and the permission vocabulary are in
`RBAC_PERMISSIONS_SPEC.md`.

The row is thin (`packages/db/src/schema/spaces.ts`): `id`, `org_id`, `name`, `is_default`,
`settings` (jsonb), `created_by`, timestamps, plus `owner_user_id` and `orphaned_at`, which make a
space personal. The only validated setting today is `allowedRedirectDomains` (`spaceSettingsSchema`,
`apps/api/src/services/spaces.ts`), capped at 20 entries and checked through `validateDomainList` on
both create and update (`apps/api/src/routes/spaces.ts`).

**Exactly one default per organization.** `idx_spaces_one_default` is a partial unique index on
`org_id WHERE is_default = true`, so a second default is a constraint violation, not a race the
service has to win. The default is created in the organization's own transaction (`provisionOrg`,
`packages/db/src/provision-org.ts`), shared by org creation and first-run bootstrap.

### Which packages a space runs

`packages` is org-scoped and has no `space_id`. The `space_packages` row is what places a package in
a space, and its `enabled` column switches it on there. RBAC spec §6.8 to §6.10 owns the rules; the
ones that shape spaces are:

- **Placed** in a space: a system package, a package homed there, a space row of its own, an offer of
  its organization reaching it (`org_package_offers`), or, for a personal space, a package its owner
  reaches through a team.
- **Active** in a space: the row's `enabled`; with no row, the deployment's default (a system
  package, and for an integration only the runtime-bound ones) or a reach (an offer, or a personal
  space's derivation). One expression says it, `activeHereSql()`
  (`apps/api/src/services/package-activation.ts`), with
  `isPackageActiveHere` (`services/space-packages.ts`) for a single question. The caller-context
  hints, the library's `state`, the type index pages and integration readiness share it, so the run
  gate and what a model is told cannot drift.
- An **index** page lists the active set of a space. The **library** lists what is placed there and
  in what state: a package somebody switched off is switched back on there.
- Running needs placement and activation. An agent placed but switched off answers
  `404 agent_not_active_in_space` at the execution doors; one the space cannot read answers the
  opaque `404 agent_not_found`, so a cross-space id leaks nothing.
- Reading a package's content is a separate question, whatever the request's space: `<type>:read` in
  a space where it is placed.
- Switching a package off keeps the row and every setting on it. Its schedules stay armed and fail
  visibly until it is on again. Withdrawing the row instead disables those schedules
  (`package_removed`).
- Outside its home a package runs its latest published version; its draft runs only for who may
  write it.

### Settings inherit from the organization

A package's settings have two levels: the space's, on its `space_packages` row, and the
organization's, one `org_package_settings` row per (organization, package). The organization's row is
written only by `PATCH /api/org-packages/{scope}/{name}/settings`, which never touches a space's row.

A space uses its own value, else the organization's:

| Setting                  | How the two levels combine                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| model, run size          | field by field, with the organization-wide default behind both (`organizations.default_model_id`, the default size) |
| generation settings      | from the level that names the model; when neither does, the space's, else the organization's                        |
| input values             | field by field                                                                                                      |
| input locks              | the space's alone; a required field locks only where the space's value or the author's `default` fills it           |
| `block_user_connections` | blocked when either level blocks                                                                                    |

**One rule, written twice.** `resolvePackageSettings` serves callers holding both rows and
`modelInForceSql` serves queries (`apps/api/src/services/package-settings.ts`; a parity test holds
them equal). The input-settings door enforces the lock rule (`assertLockedFieldsSatisfiable`). The
block is read by `userConnectionsBlocked` alone, which takes the levels the caller lifts. Every reader of a setting in force goes through one of these: the run launch, the schedule
fire, `GET /api/spaces/{id}/packages/{scope}/{name}/run-config` (`getPackageSettingsInForce` /
`getResolvedRunConfig`), the connection gates, integration activation and a model's pin counts.

**What a space's configuration doors answer.** They read and write the space's own value, and give
the inherited one beside it in an `organization` object. The value a run gets is in `in_force`,
`{ value, source: "space" | "organization" | "default" }` (`scalarsInForce` / `inputInForce`), so no
client restates the cascade. This covers the agent's `model` and `run-size`, the placement, the agent
detail's `input`, and an integration's `organization.block_user_connections`. The input carries
`values` and a `sources` map per field, and the run size is held under the operator's ceiling.

`GET` / `PATCH /api/spaces/{id}/packages/…` is the space's row alone. When a space names no model and
the organization names one, the space takes the organization's generation settings: its doors refuse
any sent (`400` on `generation`), and writing the space's model clears those it stored.

**The organization's door.**

- Writing takes `org-agents:configure` for an agent and `org-integrations:configure` for an
  integration. No API key is ever granted them. The credential must act organization-wide
  (`callerActsOrgWide`, `lib/package-access.ts`): a token or endpoint pinned to a space, or a chat
  bearer bound to spaces, gets `403`.
- The write merges: an absent field is unchanged, `null` clears a nullable one, and `values` merges
  field by field (`null` removes a field). A model the organization does not know is a `404`.
- Every settings door of both levels records one audit action, `package.settings_updated`:
  `after.level` (`organization` or `space`), `after.spaceId` for a space, `before` / `after` reduced
  to the changed fields, and `after.fields` naming changed input fields, never their values. A body
  that changes nothing writes and audits nothing. A row cleared of every setting stays.
- The organization's block of members' own connections is lifted only by an organization-wide
  credential holding `org-integrations:configure` (`configuresOrgIntegrations`; on `/api/me/…`, the
  permissions held there). `integrations:configure` in a space lifts that space's block alone, so a
  space administrator, a member in their personal space included, cannot lift the organization's.
- Both methods answer `404` unless the caller holds the type's read (`agents:read`, not
  `agents:run`) where `GET …/home` finds the package readable (RBAC spec §3.6).

The connection governance of an integration (admin pins and the default set) inherits the same way,
through its own doors under `/api/org-integrations` ([Connections](#connections)).

**Overrides and their reset.** `GET` and `PATCH` also answer `overrides`: per setting (the model,
which covers generation; the run size; the block; each input field), the spaces whose own row sets a
value, enabled there or not (`listSettingOverrides`,
`apps/api/src/services/org-package-settings.ts`).

- A space is named only where the caller reads the type, with its value and `can_reset`: the caller's
  `agents:configure` there (`integrations:configure` for the block).
- An input field's entry says whether the space locks it (`locked`); a locked entry has
  `can_reset: false`.
- A space naming no model but keeping its own generation settings, while the organization names none,
  is listed under the model with the value `null`.

`POST /api/org-packages/{scope}/{name}/settings/reset` returns a list of spaces to the
organization's value of one setting (`resetSpaceSettings`):

- One transaction, all or none. A space the caller does not see is `404`; one it does not configure,
  `403`; one locking the input field, `400 input_field_locked` (unlock it in the space first).
- Each space is audited as `package.settings_updated` (`after.level: space`, `before` holding what
  was cleared).
- An API key, a space-pinned token or the space-pinned MCP endpoint sees and resets that space only.
  A chat bearer bound to spaces enters no space on this organization-level route, so it sees none
  (`404`).

## Personal spaces

**A personal space belongs to one member and to nobody else: an organization owner or admin neither
reads nor writes it.** It is the one place where "owners and admins reach every space" is not true.
It is a structural property, not a visibility: a `private` team space is still an administrative
object. RBAC spec §3.6 is the authority; this section says where it plugs into space resolution.

**`spaces.owner_user_id` says so** (`packages/db/drizzle/0064_personal_spaces.sql`), and
`resolveSpaceRole` (`apps/api/src/lib/space-role.ts`) reads it **before** the org role: anyone but the
owner resolves no role there. The role the owner holds:

- An organization owner or admin holds `admin` in their own personal space.
- Anyone else holds the **chosen role**: their override
  (`PUT /api/orgs/{orgId}/members/{userId}/personal-space-role`), else the organization's
  `personal_space_role` (a preset or custom space role; absent = `admin`).
- A `member` below `admin` also holds `agents:delete`, `skills:delete`, `integrations:delete` and
  `schedules:delete`.
- A `guest` holds the chosen role limited to `operator` (a guest is invited to use one shared thing,
  so no default gives them more), plus those four deletes.

The setting is read in the same statement as the space and the membership, never cached.

Three CHECKs and a partial unique index hold the shape:

| Constraint                                                         | What it forbids                                     |
| ------------------------------------------------------------------ | --------------------------------------------------- |
| `spaces_personal_is_private`                                       | a personal space with any visibility but `private`  |
| `spaces_personal_not_default`                                      | a personal space as the org's default landing space |
| `spaces_orphaned_is_personal`                                      | `orphaned_at` on a team space                       |
| `uq_spaces_org_owner` (partial, `WHERE owner_user_id IS NOT NULL`) | a second personal space for the same member         |

`ensurePersonalSpace` (`packages/db/src/provision-org.ts`) upserts on that index, so provisioning is
one statement instead of a select-then-insert race. Every membership door provisions one
(`provisionMember`, `apps/api/src/services/organizations.ts`; invitation acceptance and OIDC signup
alike).

**What a personal space receives.** It never receives a share. What it reaches is derived at read
time from its owner's team memberships (RBAC spec §6.10).

**The caller's personal-space identity is not always the authenticated user.**
`callerPersonalOwnerId` (`apps/api/src/lib/view-as.ts`) answers the caller's id when the credential
declares a `user` principal, whatever the transport (RBAC spec §7). It answers `null` for a delegate
(an API key carries its creator's authority, not their privacy), for an end-user, and under a role
preview (a persona has no private workspace). Every `resolveSpaceRole` caller passes it explicitly;
there is no default, because a default would hand an API key its creator's private drafts. The
fifth argument, `personalDefault`, carries the organization's personal-space role.

**Visibility.** `isSpaceVisibleTo` (`apps/api/src/services/spaces.ts`) decides both the listing and
`GET /api/spaces/{id}`. A live personal space is a `404` to owners and admins. The one exception is an
**orphaned** one, listed to them with `access: "none"` so somebody can decide what becomes of it.

**Offboarding is a window, not a deletion.** A member who leaves
(`POST /api/orgs/{orgId}/leave`) or is removed goes through one exit (`removeMemberInTx`,
`apps/api/src/services/organizations.ts`; what it revokes is in RBAC spec §3.6):

1. It stamps `spaces.orphaned_at` and drops their explicit `space_members` rows. A re-invite inside
   the window clears the stamp and hands the space back untouched.
2. After `PERSONAL_SPACE_GRACE_DAYS` (30, `apps/api/src/services/spaces.ts`) the hourly
   `personal-space-sweeper` job closes it, one space per transaction, through `deleteSpace`.
3. A package homed in a swept space that another space still holds is **re-homed** to the default
   space; otherwise it is deleted (`emptyAndDeletePersonalSpace`, `isPlacedElsewhere`). The other
   spaces keep their rows.

**Administrative acts** share one decision, `assertSpaceAdminAct` (`apps/api/src/services/spaces.ts`),
because a `409` naming a live personal space would confirm to an admin that an id is somebody's
private workspace:

| Act                                     | Team space                    | Own personal space                 | Orphaned personal space (owner/admin)               | Someone else's live personal space |
| --------------------------------------- | ----------------------------- | ---------------------------------- | --------------------------------------------------- | ---------------------------------- |
| `DELETE /api/spaces/{id}`               | proceeds (400 on the default) | 409 `personal_space_not_deletable` | 409: `sweep-now` is the route that empties it first | **404**                            |
| `POST /api/spaces/{id}/convert-to-team` | 409 `space_not_personal`      | 409 `personal_space_not_orphaned`  | proceeds, audited `space.converted_to_team`         | **404**                            |
| `POST /api/spaces/{id}/sweep-now`       | 409 `space_not_personal`      | 409 `personal_space_not_orphaned`  | proceeds, audited `space.swept`                     | **404**                            |

So `delete` never proceeds on a personal space; the sweeper reaches `deleteSpace` directly.
`convert-to-team` keeps the contents. It only widens what members reach and withdraws nothing (an
orphaned personal space derives nothing), and it is refused on a live personal space: nobody converts
a workspace out from under its owner.

## The `spc_` id

`prefixedId("spc")` mints `spc_` plus a `crypto.randomUUID()`: a canonical lowercase dashed UUID and
nothing else. `SPACE_ID_RE`, beside it in `@appstrate/db/ids`, pins that shape:

```
/^spc_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
```

`assertSpaceId(id, param)` (`apps/api/src/lib/ids.ts`) throws a 400 `Malformed space id` on anything
else, naming the field the id arrived on.

## Resolving the space on the wire

`requireSpaceContext()` (`apps/api/src/middleware/space-context.ts`) runs for every core route family
in `SPACE_SCOPED_PREFIXES` (same file): `/api/agents`, `/api/runs`, `/api/responses`,
`/api/schedules`, `/api/end-users`, `/api/api-keys`, `/api/notifications`, `/api/packages`,
`/api/integrations`, `/api/connection-requests`, `/api/uploads`, `/api/files`. It is wired in
`apps/api/src/index.ts` behind the `isSpaceScopedPath` predicate, which the test harness reads too.

The list is core-only: a module scopes its own routes (the webhooks module takes an explicit
`spaceId` body or query field, `apps/api/src/modules/webhooks/README.md`).

Resolution order, symmetric with `requireOrgContext`:

| #   | Source                                         | Who uses it                                 |
| --- | ---------------------------------------------- | ------------------------------------------- |
| 1   | a `spaceId` already pinned by an auth strategy | API key, OIDC JWT, module strategies        |
| 2   | the `X-Space-Id` request header                | session auth, and every in-process re-entry |

**A pinned space beats the header, and a disagreement is a 403.** Otherwise a bearer scoped to space A
could send `X-Space-Id: B` for a second space of the same organization and reach its data. Session
callers pin no space, so their header is the signal.

**There is no default-space fallback.** The REST middleware returns 400 when neither the credential
nor the request names a space.

**Every path a space id can enter a request goes through `validateSpaceInOrg` or `loadSpaceAccess`**
(`apps/api/src/lib/space-lookup.ts`). Both carry the shape guard, so it lives there and not at each
call site. The shape check runs before the SELECT: a well-formed id that does not exist is a 404, a
malformed one a 400. SSE authentication calls `loadSpaceAccess`. The middleware, the module applier,
the spaces router and the MCP router go through `enterSpaceById` (`space-context.ts`), which calls
`loadSpaceAccess` when it reads the caller's membership anyway (an org role, no preview) and
`validateSpaceInOrg` otherwise.

On success the middleware sets `c.set("spaceId", …)`, and the admission sets `c.set("space", row)`,
the `SpaceContextRow` it judged the caller's role on. A service deciding for the caller takes that row
instead of reading the space again. A reader resolving other users' roles (`listSpaceMembers`) reads
the space and their rows in one statement (RBAC spec §4.4).

### The MCP endpoint and several spaces

- **The URL is the only client-side pin.** `/api/mcp/o/:org/s/:space` is readable in any client
  configuration and needs no custom header. A request there with `X-Space-Id` is a 400 naming the URL
  form. That URL is an OAuth resource of its own (`ensureMcpResourceMintable`): a token bound to the
  space is refused on the organization URL and on another space's (`enforceResourceAudience`).
- **The organization endpoint** `/api/mcp/o/:org` may enter a reachable space to authenticate the
  connection; each catalog call gets its execution scope separately. A route can act at organization
  level, need a request space, name a target in its own arguments, or read across the credential's
  reach. Organization operations carry a null space in the MCP audit event.
- **`search` spans spaces.** `space_id` is optional there: without it, it searches every space of
  `mcpOrgSpaces.reachable`, each read dispatched into its own space with that space's permissions
  (`dispatchIn`, `spaceDispatcher`, `apps/api/src/modules/mcp/spaces.ts`). A credential bound to a set
  pins each dispatch to the space it reads. Every item names the spaces where it is usable in
  `granted_in` (an agent: where it is listed; an integration-tool entry identical in several spaces is
  one entry). A space whose agents route or credential proxy refuses the caller is left out; naming
  the kind refuses it when no space allows it.
- **A call may enter A and name a resource in B.** The MCP grant is checked where the call enters,
  and REST checks the business permissions on the target. For a space-level webhook, B must also be
  within the connection's reach (named in the body, used as a list filter, or found from the webhook
  id). When the webhook row is the only source of the destination, B is the entry and needs
  `mcp:invoke`. A space-pinned connection uses its own space for webhook operations. A path naming a
  space for administration may be reached from another entry, under that route's rules and the
  credential's limits.
- **A refusal in one space never becomes the same act in another.** A permission refusal names the
  spaces that grant the act and tells the model to report it (`NO_FALLBACK_HINT`), and the user
  decides.

### The membership step

Checking that the space belongs to the organization is half the job; the other half is what the
caller may do **in** it. The space is read joined to the `space_members` row for `(spaceId, userId)`
in one statement, one snapshot (RBAC spec §4.4). For a space named by the request, from a caller with
an org role and no role preview, that statement is also the org-scoped lookup, so entering costs one
read. For a row already in hand (`applySpacePermissions`) it is read again. Either way the resolver
runs and rewrites `permissions` to `ceiling(orgPermissions ∪ spacePermissions)`, and sets
`c.set("spaceRole", ref)`. Guards downstream read the same single `permissions` set.

No role in the space is a refusal: **403 `not_a_space_member`** for `open` and `closed`, **404** for
`private`, which does not exist for someone outside it. Outside a space a caller holds org-level
permissions only, so a space-level guard never passes on an org route.

`enterSpaceById` and `applySpacePermissions` are **exported** for two families outside
`SPACE_SCOPED_PREFIXES`: the spaces router (which takes the space from the path) and a module gating
a space-level resource from its own `spaceId` field, through the core seam `enterSpaceContext`
(`@appstrate/core/permissions`). A module that skips it holds no space-level permission, and its own
guard can never pass.

The principal whose membership is resolved is `c.get("user")`: the subject of a session or dashboard
token, and the key's **creator** under API-key auth. A caller with no `orgRole` (an OIDC end-user
token, which carries a fixed allowlist and is never a space member) keeps the set its strategy wrote.

### API-key binding

`api_keys.space_id` is **NOT NULL** with `ON DELETE CASCADE`
(`packages/db/src/schema/organizations.ts`): a key belongs to one space for its whole life. The auth
pipeline pins it from the key row (`apps/api/src/lib/auth-pipeline.ts`), so an API-key caller never
sends `X-Space-Id`, and a conflicting one is the 403 above. Routes enforce two consequences:

- `pinnedSpaceScopeGuard` (`apps/api/src/middleware/guards.ts`) refuses a space-pinned credential
  (API key, OIDC end-user token) whose `:id` / `:spaceId` **path parameter** names another space. It
  is mounted on `/:id` and `/:spaceId/*` of the spaces router. It keys on the pinned space, not the
  auth method: an end-user token pins a space and has no `orgRole`, so nothing else compares the two.
  A caller that pins no space is gated per space by `applySpacePermissions`.
- `GET /api/spaces` returns only the key's space to an API key, and API keys cannot create spaces.
- `Appstrate-User` resolves the end-user **inside the key's space** (`isEndUserInSpace`): an `eu_` id
  of another space is a 403.

**A key delegates its creator's standing in that space, live.** At mint, the requested scopes are
checked against the creator's effective set in the key's space and filtered to it (`validateScopes`),
so a `builder` cannot mint `api-keys:create`. On every request the membership step runs with the
**creator** as principal and the key's `scopes` as ceiling. A creator who later loses the space
(removed, or demoted to `guest` with no row) leaves the key with `scopes ∩ orgPermissions`, which
answers 403 where it used to work. Losing a space revokes no key. Leaving or being removed from the
**organization** does revoke the creator's keys there (`revoked_at`), so a re-invite does not bring
them back.

### Other transports

- **SSE** cannot send headers, so the realtime routes take `?spaceId=` under cookie auth and resolve
  it through `loadSpaceAccess` (`apps/api/src/routes/realtime.ts`); API-key SSE uses the key's space.
  The spec declares the parameters `SseSpaceId` / `XSpaceId` (`apps/api/src/openapi/parameters.ts`).
  `GET /api/orgs/{orgId}/realtime` is the exception: cookie session only, scoped to the organization
  in its path, each frame judged by the grants of its own space. The server ends it, and the space
  streams, when an authorization change may have moved those grants (`services/realtime.ts`,
  `endStreams`).
- **CLI** pins the space per profile (`spaceId` in `config.toml`), managed with `appstrate space`
  (`apps/cli/src/commands/space.ts`); headless callers set `APPSTRATE_SPACE_ID`.
- **SPA** takes the space from the address (`/o/<org>/s/<space>/…`, `apps/web/src/lib/addresses.ts`).
  The typed client sends it as `X-Space-Id`, none under `all`, where a write names its space itself.
  It remembers per account and organization the last Studio scope and the last single space
  (`appstrate:web:lastScope`, `appstrate:web:lastSpace`, `apps/web/src/stores/scope-memory-store.ts`):
  the scope picks what `/o/<org>` opens, and neither is ever what a page shows or where a request goes.

## HTTP surface

Mounted at `/api/spaces`. The catalog verbs use the **org-level** `spaces` resource: `spaces:read`
(list), `spaces:write` (create), `spaces:delete`. Editing one space is `space-settings:write` and its
membership is `space-members:*`, both **space-level** and held by the preset `admin` only. Owners and
admins hold the org half outright; members and guests hold `spaces:read`
(`apps/api/src/lib/permissions.ts`).

| Method   | Path                                                  | Permission                  | Notes                                                                                            |
| -------- | ----------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET`    | `/api/spaces`                                         | `spaces:read`               | Filtered per caller (below)                                                                      |
| `POST`   | `/api/spaces`                                         | `spaces:write`              | 403 for API keys. The creator gets no row: they are an admin already                             |
| `GET`    | `/api/spaces/{id}`                                    | `spaces:read`               | Visible exactly when the listing shows it; hidden is 404                                         |
| `PATCH`  | `/api/spaces/{id}`                                    | `space-settings:write`      | `name`, `settings`, `visibility`, `default_role`, `icon`, `color`, `credential_proxy_open`       |
| `DELETE` | `/api/spaces/{id}`                                    | `spaces:delete`             | 409 `default_space_not_deletable`; personal spaces as in [Personal spaces](#personal-spaces)     |
| `POST`   | `/api/spaces/{id}/convert-to-team`                    | `spaces:write`              | Orphaned personal space only; body requires a team `name`; 403 for API keys                      |
| `POST`   | `/api/spaces/{id}/sweep-now`                          | `spaces:delete`             | Orphaned personal space only: empties and deletes it now; 403 for API keys                       |
| `GET`    | `/api/spaces/{id}/members`                            | `space-members:read`        | Implicit members (`source` `org_role` / `open_space`) need `members:read` too                    |
| `POST`   | `/api/spaces/{id}/members`                            | `space-members:invite`      | One of `userId` / `email` plus a role; org members only; 409 for an owner, admin or existing row |
| `PATCH`  | `/api/spaces/{id}/members/{userId}`                   | `space-members:change-role` | 404 when there is no explicit row                                                                |
| `DELETE` | `/api/spaces/{id}/members/{userId}`                   | `space-members:remove`      | Answers `access_after: "implicit" \| "none"`                                                     |
| `GET`    | `/api/spaces/{id}/packages`                           | `spaces:read`               | Only types the caller may read, within the credential ceiling                                    |
| `POST`   | `/api/spaces/{id}/packages`                           | per package type            | Activate (below)                                                                                 |
| `GET`    | `/api/spaces/{id}/packages/{scope}/{name}`            | `spaces:read`               |                                                                                                  |
| `PATCH`  | `/api/spaces/{id}/packages/{scope}/{name}`            | per package type            | `modelId` / `generation` / `run_size` under `configure`; never activates                         |
| `DELETE` | `/api/spaces/{id}/packages/{scope}/{name}`            | per package type            | Deactivate (below)                                                                               |
| `GET`    | `/api/spaces/{id}/packages/{scope}/{name}/run-config` | `agents:read`               | Resolved per-space config and overrides. No version: a space selects no definition               |

**`PATCH /api/spaces/{id}`.** A personal space takes none of the fields, `name` included: `409
personal_space_immutable` (an empty body is a 200 that writes nothing).

**Activate, `POST …/packages`.** `agents:configure` / `skills:write` / `integrations:install`,
waived in the caller's own personal space, which takes only what [Personal spaces](#personal-spaces)
lists. A package not yet placed there also needs `<type>:share` in its home, and is then placed and
switched on in one transaction (`placePackage`). Without that right the door only switches on an
existing row: no row is a 404. It answers 201 when this call switched it on, 200 when it already was.

**Deactivate, `DELETE …/packages/{scope}/{name}`.** Sets `enabled = false`, 204, keeping the row and
its settings. A package on by the deployment's default with no row gets one written `false`, so the
opt-out sticks; one not on at all is a 404. The permission is `integrations:uninstall` for
integrations, else the `POST` one, with the same personal-space waiver.

**The listing** is filtered per caller:

- An owner or admin sees every team space.
- A member sees the `open` ones plus the `closed` / `private` ones they hold a row in; a `closed`
  space without a row is listed with `access: "none"` (visible, not enterable).
- A guest sees only the spaces they hold a row in.
- An API key sees its own space.
- Personal spaces: the caller's own is always listed; someone else's is listed to nobody, except an
  orphaned one to owners and admins, with `access: "none"`.

Order: default first, then personal spaces, then team spaces, each oldest first. Each item adds
`visibility`, `default_role`, `access` (`"member" | "none"`), `role` (`{ preset_role, name }`,
`{ custom_role_id, name }` or `null`) and `permissions`, the caller's effective set there with the
ceiling applied, so a client decides what to render without deriving from a role name. Setting
`visibility` to anything but `open` on the default space is a 400, and a DB check backs it.

`GET /api/spaces/{id}/roles` needs `space-members:invite`, `space-members:change-role` or
`space-settings:write`, and returns only roles whose effective grants fit the actor's permissions in
that space. The same ceiling guards assigning a role, changing the implicit default, opening a space
and removing a row that would expose a stronger implicit role. `POST …/members` never overwrites a
membership. Adding by exact email neither lists the org directory nor sends an invitation.

Member mutations record `space.member_added` / `space.member_role_changed` / `space.member_removed`.
Someone not yet in the organization is invited through `POST /api/orgs/{orgId}/members` with
`space_assignments`, applied on acceptance. Space mutations record `space.created` / `space.updated`
/ `space.deleted` with `resourceType: "space"`.

**Wire shape.** `object: "space"` (and `object: "space_package"` on placement rows). Four fields stay
camelCase, per `docs/CASING_CONVENTIONS.md`: `id` and `spaceId` (carve-out 4b), `isDefault` and
`allowedRedirectDomains` (carve-out 4n). The space-package fields are snake_case (`installed_at`,
`package_type`, `package_source`, `draft_manifest`). The route renames `createdBy` to `created_by`
(`toSpaceWire`). The two personal-space columns never travel as they are (`spaceWireForCaller`):
`owner_user_id` becomes the boolean `personal`, since the caller either owns the space or cannot see
it, and `orphaned_at` is sent only to an owner or admin, who can act on it.

## Reading across spaces

Every write acts in one space. A read may span the spaces of one organization, on org-path routes
(`/api/orgs/{orgId}/…`, no `X-Space-Id`, `apps/api/src/routes/cross-space-reads.ts`):

| Kind            | Routes                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------- |
| lists           | `…/runs`, `…/runs/summary`, `…/schedules`, `…/files`, `…/agents`, `…/packages/skills`, `…/packages/integrations` |
| notifications   | `…/notifications`, `…/notifications/unread-count`, `…/notifications/{id}`                                        |
| integration use | `…/integrations/calls`, `…/integrations/{scope}/{name}/usage`, `…/integrations/{scope}/{name}/unused-access`     |
| agent memory    | `…/agents/{scope}/{name}/persistence`                                                                            |
| single rows     | `…/runs/{id}`, `…/schedules/{id}`, `…/files/{id}`: found in whichever reached space holds them                   |

None of them enters a space: the authorization is the reach itself, which runs, integration calls and
integration usage narrow with `?spaceId=`.

**The reach** is `callerReachableSpaces` (`apps/api/src/lib/reachable-spaces.ts`): the listed spaces
where the caller holds a role, each with the effective set there (persona overlay and credential
ceiling applied). A `closed` space not joined, or a `private` one without a role, is not reached.

- A request pinned to a space, by its credential (`credentialSpaceId`) or by a dispatch acting in one
  space (`dispatchPin`, `lib/internal-dispatch.ts`), reaches that space only, on every door of the
  request.
- The space-pinned MCP endpoint pins the credential itself, on the request and its dispatches
  (`confineToEndpointSpace`, `lib/auth-pipeline.ts`). Whatever reaches it, an organization token or a
  session, is bound to the endpoint's organization and space and capped at the API-key scope
  allowlist.
- A credential bound to a **set** of spaces reaches, per request, the one space the request entered,
  none when it entered none ([The chat's bearer](#the-chats-bearer-is-a-credential-bound-to-a-set-of-spaces)).
  The whole set (`enterableSpaces`) is read only by the MCP admission, which picks the space a request
  enters, and from its list by that connection's skills (`skills/list`, `resources/read` of a
  `skill://` URI) and agent launch prompts, each read in the space it names.
- The package reach behind `home_*` (`packageAccessSpaces`, `lib/package-access.ts`) is this same
  reach.

**Two preambles**, both refusing an end-user (403) before reading the query:

- `readAcrossSpaces`: the route names its read permissions once. The scope ceiling derives from them
  (a delegated credential holding none is a 403, not an empty page), and `readableSpacesAcross` keeps
  the reached spaces granting one, one `SpaceGrant` per space.
- `readOwnAcrossSpaces`: the caller's own notifications. Their space route asks no role grant, so
  every reached space admits them, under the ceiling `NOTIFICATION_FEED_CEILING` (a run read).

Query parsing is strict on both the single-space and cross-space door, one schema per route
(`parseStrictQuery`, `parseEmptyQuery`, `apps/api/src/lib/list-query.ts`): an unknown parameter, or a
value outside a closed set (`unread=1`, `kind=all`), is a 400.

**One function per read.** The single-space route calls the same `respond*` function with its one
grant. Lists and single reads are one query whatever the number of spaces, and every rule a
single-space read takes from the caller's permissions is taken from the grant of the row's space:
which runs (`runReadCondition`), a run's `input` and `message` (`readsAgentContent`), a schedule's counters, a
file's visibility and `keep` / `delete`, whose memory. A single read answers the same opaque 404 for
a row outside the reach or not shown by its space's grant.

- An agent's persistence is read per space, because each space has its own actor partition
  (`persistence:delete` there reads every actor's rows; anyone else reads their own and the shared
  ones). Its placements are one read (`packagePlacementsInSpaces`).
- An index lists each space's active set; a package active in two spaces is one row
  (`activeInSpaces`, `services/space-packages.ts`).

**Rows carry their space**, on single-space routes too: `spaceId` on runs, schedules, files,
notifications and persistence rows; `space_ids` on index rows (the home first when included, then in
listing order). A package detail's `space_ids` names the reached spaces with the type's sight where
it is active, possibly none; `read_space_ids` names all its readable placements, switched-off ones
included. A direct package link finds them through `GET /api/packages/{scope}/{name}/home`.

**Removing a package counts runs across the organization.** Deleting a package or a version takes it
from every space, so both answer `409 agent_in_use` while any space has a run of it pending or
running. Publishing creates an immutable snapshot and restoring updates the draft; both proceed with
active runs.

**The web client's « Tous les espaces »** (`apps/web/src/hooks/use-spans-spaces.ts`,
`lib/space-lists.ts`) draws its lists from these routes. Every write still goes to a single-space
route: a row's action acts in the row's space. An action naming no space is offered where some space
grants it; its trigger becomes a menu of them (`hooks/use-space-action.tsx`) and acts in the chosen
space, naming it on every request, while the address does not move.

### Chat across spaces

A conversation belongs to the organization and its author. `chat_sessions.space_id` is its **origin
space**, the space selected when it was created (NULL from « Tous les espaces »). It is **not an
owner**: spaces filter conversations, as on every page. Routes are `/api/orgs/{orgId}/chat/*`: org in
the path, `X-Space-Id` ignored, the dashboard's own session alone served
(`403 dashboard_session_required`, [CHAT.md](CHAT.md)).

#### Origin space and limit

- `POST …/sessions` takes `{ title?, spaceId?, restricted? }`. `spaceId` is the origin and must be in
  the acting set (400 naming the field). `restricted: true` limits the conversation to it and needs
  `spaceId`. A turn that creates the row lazily takes the same two fields, and only then.
- `PATCH …/sessions/{id}` takes `restricted` and `spaceId` beside the title and the model.
  `restricted: true` needs an origin in the acting set; `false` is always allowed and keeps
  the origin.
- A conversation without an origin gets one only by being limited to it: `spaceId` with
  `restricted: true`, while the stored `space_id` is NULL. Origin and limit are written in one
  statement, under the "no turn in flight" guard (409 `chat_turn_in_flight`). Once set, the origin
  never changes. A space deleted in between is the same 400 naming `spaceId`.
- A message claims the conversation only if its origin and limit are still those it read
  (`claimMessage`), so a message that read "no origin" before such a PATCH is refused
  (409 `chat_turn_scope_changed`) rather than run unlimited.
- `chat_sessions` has a CHECK: `restricted = false OR space_id IS NOT NULL`.
- **Deleting the origin space detaches the conversation**: `deleteSpace` nulls `space_id` and clears
  `restricted` in one statement (the FK has no delete action, so a delete skipping it is refused; an
  organization delete removes the conversations). The space leaves `chat_session_spaces` by cascade. Files the conversation holds in that space go with
  it; those elsewhere stay. It then behaves as one started from « Tous les espaces », and its author
  opens it while they read every remaining touched space. Deleting the conversation detaches or
  deletes all its files (`detachOrDeleteContainedFiles`).

**The origin space gives two things.**

1. The **default space for an act that names none** (`resolveCallSpace`,
   `apps/api/src/modules/mcp/call-space.ts`), in this order:
   1. one reachable space (a limited conversation);
   2. a space the user names;
   3. for an inline run, a new package or an MCP client's direct integration tool call, the caller's **personal**
      space, whatever their role there;
   4. any other act needing a request space: the origin space;
   5. with no origin, a new connection (`initiateIntegrationConnect`, `initiateIntegrationOAuth` or
      `importIntegrationConnection` without `connection_id`) and `getIntegration` fall back to the
      personal space (`default: { personal: "fallback" }` in `x-appstrate-space`); a reconnect leaves
      the choice to the caller.

   The order is published so a client can predict where a run it asks for appears. With no
   destination, the server returns the eligible spaces; the chat shows them and waits for a
   new user turn, whose choice serves the requesting tool throughout that turn (`invoke_operation`:
   for that operation id). Every call rechecks access; if every offered space became unavailable, the
   chat explains how to ask again. The default is not a pin: when that space cannot serve the request,
   the assistant stops and asks, and never activates, connects or switches space on its own.

2. The **limit** (`restricted`, « Limiter à {espace} » in the composer; `limitAvailability`,
   `packages/module-chat/src/ui/conversation-scope.ts`). A conversation with an origin limits to it in
   one click. One without an origin takes the space it limits to as its origin: named when the chat
   acts in one space, picked otherwise. Before the first message the choice only sets what the
   creating turn sends; undoing it restores no origin. A conversation that gains an origin is listed
   under that space. The spaces it touched before stay recorded.

#### Unlimited and limited conversations

Every conversation uses the organization MCP endpoint (`/api/mcp/o/:org`) over the turn's spaces: the
acting set, or the origin space alone when limited. One mechanism confines both, the space allowlist
the bearer carries. When limited:

- tools list that one space and calls resolve there;
- the bearer's ceiling is the origin's effective set, keeping of the org-level half only the reads the
  turn needs (`limitedConversationPermissions`, `packages/shared-types/src/chat/turn-permissions.ts`), then narrowed by
  `turnPermissions`;
- the message lists that space only, and says the user lifts the limit in the composer;
- a turn is a 403 once the caller can no longer act in the origin space;
- the skills catalogue and picker read the origin space alone (else the acting set).

**The acting set** is the reach narrowed to spaces where the caller holds `chat:write`, `chat:read`
and `mcp:read` together (`CHAT_ACTING_PERMISSIONS`, `@appstrate/core/chat-contract`, the one
definition, read through `chatActsIn`). The module and the web shell each compute it with that
predicate; the MCP server does not, it enforces the allowlist the bearer carries. It bounds the spaces
the message lists, where a call may act, the bearer's ceiling, where gallery attachments resolve
and the skills catalogue. A turn is admitted only when the set is non-empty.

#### Attachments

- A file attached in the composer is uploaded into the caller's **personal** space from every screen
  and held by the conversation (`chat_session_id`, `resolveChatAttachment`, refused under a role
  preview). It touches no space, so a limited conversation stays limited: every later read of it
  (image and PDF inputs, `read`, `read_resource`, a run given it) resolves through the conversation's
  container, the bearer naming the session (`requestFileAccess`).
- A space named by a tool call (`space_id`, `skill://`) is refused outside the turn's spaces and
  recorded before the call. The bearer reads any other file by id in that space only, so the files a
  call's arguments name record nothing of their own.
- An `appfile://` URI passed to `read_resource`, or to `read` without a space, reads in the file's own
  space (`requestedSpaceId`); a file of any other space answers as missing. A served read records the
  space before returning content (`TurnSpaces.fileSpace`); a refused one records nothing and reveals
  nothing. The conversation's own files in the caller's personal space name no space.
- A gallery file resolves in one of the turn's spaces and touches it. Thumbnails and downloads use the
  space recorded on the sent attachment (`spaceId` of its transcript `file` part). Files die with the
  conversation; a run of another space that consumed one keeps no claim (FILES.md).

#### The touched set

The touched set T is the origin space plus the `chat_session_spaces` rows (`touchedSpaces`,
`packages/module-chat/src/persistence.ts`, the one SQL definition). A space that becomes the origin
leaves the rows and stays in T once.

- **Recording.** Every call acting in a resolved space, every `read_resource` naming one, and every
  gallery attachment records its space **before** the act. Organization-level calls record nothing.
  A conversation that replies to a run starts with the spaces of the whole exchange
  ([CHAT.md](CHAT.md#replying-to-a-run)).
  A space outside the turn's spaces is refused and recorded nowhere.
- **Cross-space search** records the spaces that supplied at least one rendered entry
  (`structuredContent.searched_spaces`, named by `granted_in` of the listed agents, skills and tools
  and of their notes), before the result reaches the model. A queried space that rendered nothing is
  not recorded; an entry cut by `limit` does not count; counts and `unsearched` record nothing. A
  result naming a space outside the turn's, or one that cannot be recorded, is withheld and refused.
- A skill read through `resources/read` records its space first; a skill injected into the prompt
  records none (skills are procedures, not data), and neither does a space the message's platform part
  details (`CHAT.md`).
- **Visibility.** A conversation is listed and opened only while the caller reaches every space of T
  with `chat:read`. One with an agent asks for more ([CHAT.md](CHAT.md#the-list-holds-two-kinds)).
- **Lists.** `GET …/sessions` lists visible conversations; `?spaceId=X` keeps those where X ∈ T or T is
  empty (a space the caller cannot read chats in is a 400; cursor and `?q=` apply within). Each DTO
  carries `spaceId`, `restricted` and `space_ids` (T: origin first, then by touch time).

#### The chat's bearer is a credential bound to a set of spaces

A message's bearer is opened over the conversation's spaces, which the auth pipeline exposes as
`credentialSpaceIds` (`AuthResolution.spaceIds`), those the person still acts in at each request. The platform rule is generic, with no chat branch:

- Such a credential reaches those spaces only (`callerReachableSpaces` cuts to them,
  `enterSpaceById` answers 404 for any other), and each request acts in **one** space, the one it
  entered, for reads as for writes. A file named by id is read in the entered space only, through REST,
  `invoke_operation` and the MCP tools alike. The one exception: the uploads its issuing conversation
  holds in the caller's personal space.
- A **placement write** spans two spaces, the home that authorizes and the target, so it is judged over
  the whole set (`placementAccessSpaces`, `lib/package-access.ts`): activation
  (`POST /api/spaces/{id}/packages`), `POST` / `DELETE …/shares`, and the root placement of a bundle
  import.
- Launch refusals read the whole set for `active_in_spaces` (`credentialReachableSpaces`,
  `lib/launch-spaces.ts`), and so does an inline launch's dependency check
  (`assertLaunchDependenciesAccessible`), so a dependency homed in another space of the set reaches the
  `integration_not_active` gate instead of a 404. The bearer may enter any of these spaces, so this
  reveals nothing it cannot read.
- Only a bound credential ignores a per-call dispatch pin there. Every other read
  (`GET …/shares` included) and the configure and deactivate doors keep the one-space reach. A home
  outside the set is unreachable either way.
- Sessions, MCP instance tokens and organization-audience delegates are bound to no set and keep their
  reach across spaces.

**A confined credential** (a pin or an allowlist, `credentialConfinedToSpaces`, `lib/view-as.ts`)
reaches no org-level resource spanning every space that the platform scopes by credential. It:

- creates, lists (`?all=true` included), reads and changes no org-level webhook;
- never shares a connection into every space;
- names no person as a package share target;
- opens no conversation or turn (`ReachedSpaces.confined`);
- reaches only those of its owner's connections that serve one of its spaces (scoped there, or
  org-wide for an integration that space runs; `meConnectionAuthorityFilter`,
  `services/connection-reach.ts`), and writes (renames, deletes, reconnects) none that serves the whole
  organization.

**One exception, for connections only.** The bearer's signed `restricted` claim
(`AuthResolution.spaceIdsRestricted`; absent or non-boolean means restricted) tells a limited
conversation from an unlimited one. An unlimited conversation acts on its member's connections of its
own organization as the member's session does, org-scoped rows included (`connectionPrincipal` binds
it to the organization with `spaceIds` null). It stays confined for every rule above.

So every tool's `space_id` enum, the « Available in » lists, `skills/list`, the prompts and the
`unknown_space` refusal come from the set, and `invoke_operation listOrgRuns space_id=A` from a chat
reads space A only. What the credential may do at org level depends on the conversation:

- **Unlimited**: the ceiling keeps the caller's org-level grants, so an organization admin's chat
  creates an org model or an invitation as their session would.
- **Limited**: the ceiling keeps of the org-level half only `LIMITED_ORG_READS` (`org:read`,
  `spaces:read`, `members:read`, `models:read`). It creates or changes no org model, provider
  credential, org OAuth client, invitation or org setting, whatever the caller's role. The prompt lists
  the turn's permissions, so it says the same.

## Dashboard addresses

The address is the only source of a page's organization and space, so two tabs can work in two
organizations. The grammar is `apps/web/src/lib/addresses.ts` and
`@appstrate/core/dashboard-addresses`; the shells are described in `apps/web/DESIGN_SYSTEM.md`.

| Level        | Address                                                          |
| ------------ | ---------------------------------------------------------------- |
| Instance     | `/login`, `/invite/<token>`, `/onboarding/create`                |
| Account      | `/account/…`                                                     |
| Organization | `/o/<org>/{catalogue,packages,settings,me,onboarding}/…`         |
| Work         | `/o/<org>/s/<space>/…`, the chat under `/o/<org>/s/<space>/chat` |

- **The space segment is mandatory in the Work level.** `all` stands for « Tous les espaces »; space
  ids start with `spc_`, so the word cannot collide. An optional segment would make a space page look
  like an organization page, and a query parameter is lost at the first link that forgets it.
- **`<org>` is the slug or the id**, which the web replaces by the slug. A link the server sends names
  the id, so renaming the slug does not break it.
- **`<space>` is the raw id.** A space slug would need its own uniqueness rule and would break on a
  rename.
- **A run, schedule, file or notification opened from `all` stays under `all`.** The API finds its
  space; entering it would flip the space selector on every click.
- **What a page shows never depends on a remembered space.** Storage only chooses which address
  `/o/<org>` opens.
- An address outside these shapes answers not found: there is no redirect table.

## Connections

A connection (`integration_connections`, `packages/db/src/schema/integrations.ts`) never serves beyond
the OAuth client that minted it: a refresh token is bound to the client that obtained it
(RFC 6749 §6). `org_id` is NOT NULL; `space_id IS NULL` is an org-scoped row.

| Made by                                                                                                     | Scope                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| a member's session, whatever the client (any reach, or none: API key, basic, fields, login)                 | the organization: `space_id` NULL, `origin_space_id` the space it was connected from; served only where its minting client reaches  |
| an end-user, whatever the client                                                                            | that space (CHECK `integration_connections_end_user_is_space`), never shared (`assertConnectionShareable`)                          |
| a delegated credential (API key, third-party token) or one confined to spaces (a pin or a chosen allowlist) | its space; a fields or login reconnect renews the secret and keeps the scope                                                        |
| a chat conversation not limited to a space                                                                  | as its member's session, within its organization (`writesDelegated`, `connection-principal.ts`, the one rule of every connect door) |

The run-kickoff connect offer is one of those doors.

### OAuth clients

An integration OAuth client (`integration_oauth_clients`) has no home of its own. It reaches its
integration's home (`packages.home_space_id`; none for a system integration) and, like an org offer,
the team axis plus team spaces chosen one by one. Space X is reached when:

- X is the integration's home; or
- X is a team space and the client has `all_team_spaces`, or X is in
  `integration_oauth_client_spaces`; or
- X is a personal space whose owner holds `agents:run` in a team space the client reaches (derived,
  never stored).

Reach is computed, never stored per space: `clientReachesSpaceSql`
(`services/oauth-client-reach.ts`) over the one rule of `services/space-reach.ts`, which offers and
connections share. The lifecycle is in `apps/api/src/services/oauth-clients.ts`, whose writers take
one lock order (`lockClientWriteScope`, third step `lockAuthClients`). The header of that file states
the order every writer of packages, clients, governance, spaces, connections and space choices
follows.

The org default (`is_default`) and an auto-provisioned DCR/CIMD client reach every team space
(CHECKs). A space lists, and may choose, the clients that reach it.

**Auto-provisioned clients.** The platform registers one itself (RFC 7591) for a remote MCP auth. The
first connect from any space registers it, and every other space reuses it.

- Its `issuer` names the authorization server it was registered with when that server is chosen per
  connection (AFPS §7.3: an oauth2 `issuer` or a `source.remote.url` templated over connection
  variables, §7.12). `NULL` means the manifest's fixed server. Only an auto-provisioned row may set it
  (CHECK `ioc_issuer_is_auto`).
- The unique index `idx_ioc_one_auto` (`org_id`, `integration_package_id`, `auth_key`,
  `coalesce(issuer, '')`, where `auto_provisioned`) holds one machine client per authorization server
  per organization. Two connections of `@appstrate/gitlab-mcp` to `gitlab.com` share a client; one to
  a self-managed instance registers its own. A client is never presented to another issuer.
- Such an auth takes no client an administrator registers by hand: each connection names its own
  server.

**Which client a space uses** is decided at read time (`resolveSpaceDefault`,
`services/oauth-client-defaults.ts`), never stored for it by a writer:

1. its own choice (`PUT …/default-client`; `client_ref: null` always succeeds and drops it);
2. else the org default, when it reaches the space;
3. else the single client reaching it;
4. else `409 oauth_client_default_missing`.

A client leaving a space deletes that space's choice of it, and widening it again restores none.

**Enforcement.** The organization can enforce its default (`default_enforced` on the default's row,
CHECK `ioc_enforced_is_default`;
`PUT /api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/enforcement`
`{ enforced }`, `org-integrations:configure`). The same function then answers the org default before
any choice, in every space. These answer `409 oauth_client_enforced`: a space's choice
(`client_ref: null` excepted), a `client_ref` naming another client on a connect, the callback of a
connect started through another client, and registering a client short of every team space. Stored
choices are kept, other clients' connections are untouched, and the flag follows the default to
another client and falls with it.

**Listing.** The client list carries `default`, `default_enforced` and, on a space list, `automatic`
(what the space resolves to without its own choice). The organization's list
(`GET …/auths/{authKey}/clients` under `/api/org-integrations`) adds `overrides`: the spaces the
caller sees that hold a choice, `[{ id, name, value, can_reset }]`, `value` the chosen `client_ref`,
kept and listed while enforced (`overridesAmong`, the shape every organization setting uses).
`POST …/default-client/reset` `{ space_ids }` (`org-integrations:configure`, a user credential acting
org-wide) drops the named spaces' choices (`resetSpaceDefaultClients`): one transaction, refused
whole like the other resets, each space audited as its own door audits it.

The space list `GET …/auths/{authKey}/clients?connection_id=` keeps only the clients a reconnect of
that connection from the space may use: those reaching every space the connection is used in.

**Writing a client.** Space routes only: `POST …/auths/{authKey}/oauth-clients` (optional `access`),
`PATCH` / `DELETE …/oauth-clients/{clientId}` and `PUT …/oauth-clients/{clientId}/access`
`{ all_team_spaces, space_ids }`, the one door of a client's access, answering 200 with it. There is
no per-space item door.

- A client reaching no space the caller sees is `404` on the last three, except to an organization
  administrator (`org-integrations:configure`), who sees every client of the organization, so a
  client reaching nothing stays theirs to fix or delete.
- A client of an integration homed in a personal space is visible to that owner alone: organization
  administrators get a 404 too (RBAC spec §3.6).
- Create, `PATCH` and the list answer the same `access` and `allowed_actions`.
- The team axis stands alone (`400 validation_failed` on `space_ids`), and turning it on deletes the
  chosen rows.

**Who governs it** (`clientActions`, from the `ClientGovernor` every write requires; a confined
credential never holds the organization axis, and platform provisioning passes `SYSTEM_GOVERNOR`):

- An access change that gives or keeps the team axis needs `org-integrations:configure` **and** a
  governor of the integration's home (`org-integrations:configure` alone for a system integration),
  like a package's axis needs `<type>:share` plus the administrator role (`accessChangeRefusal`).
- Otherwise, whoever governs the integration: `integrations:configure` in its home, or
  `org-integrations:configure` for a system integration. A governor of a chosen space alone changes
  nothing, and the integration's governor needs no permission in the space it chooses, only to see it.
- A chosen space added that the caller cannot see is `404` before any other check (an unseen one
  already there is kept); an unknown space is `404`. A seen one that is the home or a personal space is
  `400 validation_failed` on `space_ids[i]`, coded `home_space` or `personal_space`
  (`assertAccessSpaceIds`, the same answer as the package and connection access doors).
- A client of a system integration has no home, so an access reaching no space is
  `400 validation_failed` on `access` at creation, adoption and change.

**Creation.** `createIntegrationOAuthClient` is behind the space door; `createAutoProvisionedClient`
(DCR) gives the organization a client reaching every space, with no `access`. A new client of an
organization integration serves its home alone, and one of a system integration the whole
organization, unless `access` says otherwise. A platform client is adopted once per organization
(`{ system_client_ref }`; `409 system_client_already_adopted`). The first manual client reaching every
space becomes the org default when there is none; no space choice is written.

**The default in use.** `default_in_use` is true for the org default while another manual client
reaches every space; `allowed_actions` then omits `delete`, and deleting or narrowing it is
`409 default_client_in_use`.

**Spaces and homes moving.**

- Deleting a space touches no client: a space homing a package is refused (`409 space_homes_packages`)
  and chosen-space rows cascade.
- Moving an integration's home (`PUT /api/packages/{scope}/{name}/home`) carries its clients. It also
  needs `integrations:configure` in both homes (403), clients or not. The new home leaves every
  client's chosen spaces, and a client whose axis did not reach it enters it. With
  `keep_in_previous_home` and a team space left, that space becomes a chosen space of each client
  without the axis; otherwise a client not covering the previous home leaves it like a narrowing, which
  may refuse the move with `409 connection_pinned` (an admin pin or org default there names a
  connection it minted).
- Audit: each client whose access or reach changed records
  `integration.oauth_client.access_changed` under the new home with
  `after.reason: "package_home_moved"`, plus `space_entered` / `space_left`. A personal previous home
  is named by its owner (`before.integrationHomeOwnerUserId`), never by id, which only its own
  `space_left` carries (RBAC spec §3.6).
- Every access change names entered and left team spaces by id, each with its own `space_entered` /
  `space_left`. Personal spaces are reached by derivation, so no access change enters or leaves one.
- A schedule disabled because its client no longer reaches the space carries
  `disabled_reason: connection_out_of_client_reach`. The personal-space sweeper re-homing an
  integration audits each client entering the default space as the platform (`actorType: "system"`,
  `after.reason: "personal_space_swept"`). A client's audits land in its integration's home (the
  organization for a system integration). Converting a personal space to a team space withdraws
  nothing.

### Where a connection serves

One predicate, `apps/api/src/services/connection-reach.ts`, behind the resolver, pickers, pins,
defaults, schedules and the credential proxy. With the integration active in space S, a row reaches S
when it belongs to S's organization and either `space_id = S`, or it is org-scoped and its minting
client reaches S (`connectionInSpace` adds `mintingClientReaches`; a `client_ref` that is not a client
id, a system client or none, bounds nothing).

- An actor binds their own rows and the rows shared into S.
- Registering a client changes which client mints new connections, never which existing ones serve.
- A credential-proxy call that names no run reaches the same rows with `credential-proxy:call`, and
  only the actor's own (`ownUsableInSpace`) with `credential-proxy:call-own` alone.
- When user connections are blocked in S (`space_packages.block_user_connections` or the
  organization's, `userConnectionsBlocked`), an own row binds in S only when shared into S or made in S
  (`coalesce(space_id, origin_space_id) = S`): a row made in S passed the creation gate there.
- Sharing a row into a space its client does not reach is refused. A reconnect through a client that
  does not reach every space the row is used in is `409 client_reach_too_narrow`
  (`extensions.space_ids`).
- Narrowing a client out of space T deletes T's choice of it, withdraws the shares into T of the rows
  it minted, disables every schedule there naming one (the owner's included,
  `connection_out_of_client_reach`) and drops them from the owner's pins there
  (`forgetConnectionsInSpaces`). It is refused while an admin pin or org default of T names one.
  Widening makes the rows serve where the client now reaches.
- A space-scoped row serves its space alone, a member's included (`scripts/migration/README.md`,
  "0069").

**Reconnect refusals are named.** On `GET /api/me/connections` and the integration's connection lists,
`reconnect_blocked_by` says why `allowed_actions` lacks `reconnect` on the caller's own row:
`unidentified_account` (no account id was recorded, so a renewal cannot be checked against it),
`this_space` (a space list: not from this space) or `no_space` (the account list: from no space).
`reconnect_space_id` and `replacement_space_id` name where to reconnect or to connect a replacement.

### Direct access switch

`spaces.credential_proxy_open` (default `true`, `PATCH /api/spaces/{id}` under
`space-settings:write`, audited `space.updated`) decides whether a connection's credential, or an
unauthenticated integration's tools, are reachable directly in S outside a run:

- `GET /api/credential-proxy/connections`, `GET /api/credential-proxy/tools`,
  `POST /api/credential-proxy/tools/call`
- `/api/credential-proxy/proxy` without `X-Run-Id`
- the authenticated `POST /api/integrations/{packageId}/discover` (the sync of an unauthenticated
  server needs no proxy right and is not closed)

Closed, they answer `403 credential_proxy_closed` naming S, for every role, owners and admins
included (`reachOutsideRun`, `services/credential-proxy/access.ts`). The MCP tool
`call_integration_tool` and the `integration_tool` kind of `search` / `describe` are not declared for
S to an external client (`deriveMcpSurface`). On the organization URL, those with `space_id` naming S are refused with the
same code (`spaceActRefusal`), while a `search` naming no kind leaves the kind out.

Runs keep their connections: a platform run reaches them through the credential proxy core or, for a
local integration, its sandbox's sidecar, and a remote run (`X-Run-Id`) its bound ones
(`authorizeProxyCall`). So the switch closes direct access only: a member who may launch an inline run
can still have an agent make the call inside it, which their inline-run permission governs. It is a
column, not a `settings` key, because `PATCH` replaces `settings` whole. A personal space keeps it
open (`409 personal_space_immutable`).

### Fallback

With no pin, default or override, the actor's one serving own row binds; several answer
`must_choose_connection`, listing every serving row, least privilege first
(`INTEGRATIONS_RUNTIME.md`). Scopes order the list; neither they, the account nor the origin space
choose. A shared row never binds by fallback, and under an admin pin or enforced default the fallback
adds nothing: the imposed set binds, plus the member's own additions when the pin opens them.

An enabled schedule write takes no fallback. When the caller writes for themselves, the server names
their one row in `connection_overrides` (`withScheduleFallback`). A write for another member is not
asked (how many rows they hold is theirs to know): a fire binds their one row, and disables the
schedule over several (`connection_choice_invalid`). Removing the pin or default that alone named a
set for an enabled schedule disables it (`connection_set_unnamed`).

### Admin pins and defaults inherit from the organization

The organization holds its own admin pin per (agent, integration), `org_integration_pins`
(`/api/org-integrations/{scope}/{name}/pins…`), and its own default set per integration,
`org_integration_defaults` (`…/default`), both under `org-integrations:configure` on a user credential
acting org-wide. In a team space the one in force is the space's own, else the organization's; a
personal space has only its own. `services/admin-pins-in-force.ts` and `services/defaults-in-force.ts`
state the rule once, and every reader goes through them: the resolver and its readiness verdict
(`source: org_default` whatever the level), schedule governance, member pin checks, the space's pin
list (each with its `level`; an organization pin only for an agent placed there), connection locks and
guards, and `GET /api/integrations/{packageId}/default` (with `level`).

**What an organization pin or default may name.** Only organization connections shared with every
team space, minted (through OAuth) by a client whose team axis is on. While one names a connection:

- the connection cannot be deleted or stop being shared with every team space (`409 connection_pinned`,
  whatever `space_ids` keeps);
- dropping the team axis of its client is refused the same way;
- reconnecting it through an organization client without the axis is `409 client_reach_too_narrow`
  (empty `space_ids`), before consent and at the write; a reconnect choosing no client keeps the
  current one when the space's default cannot be resolved or would be refused.

One exception, since a departure cannot be refused: when its owner leaves or is demoted below admin,
the all-team-spaces flag clears with no pin check (`removeMemberInTx` and the role change, through
`unshareConnectionsOfOwnersWithoutAccess` with `stopSharingAllTeamSpaces`). The connection then stops
serving the spaces the owner no longer reaches (all of them on a departure) and any created later, and
runs bound to it there by the organization fail with `pinned_connection_unavailable` until an
administrator edits the setting.

**Effects of a change.**

- Writing or deleting an organization pin applies, in every team space where it is in force, what the
  same write on a space's pin applies there: member pins purged when closed, schedules left unnamed
  disabled, an open pin refused where an enforced default stands
  (`409 connection_additions_conflict`). Deleting a space's own pin returns it to the organization's,
  under the same rules.
- One transition applies every change of the default in force (`applyDefaultTransition`,
  `services/space-integration-defaults-service.ts`): a space's write or delete, the organization's (in
  every team space holding none of its own), a reset. It purges member pins when either side is
  enforced, disables schedules narrowing a removed enforced floor when the new default is soft,
  disables those left unnamed when none remains, and refuses an enforced default with
  `409 connection_additions_conflict` while an admin pin in force there, of an agent active there, is
  open to additions. Admin pin writes check the default in force in turn.
- A space's write is judged
  against the default before it, so a team space writing its own soft default over an enforced
  organization one removes that floor there.
- Converting a personal space to a team space (`convertPersonalSpaceToTeam`) brings every
  organization pin and default it lacks into force there, each with its transition (`applyAdminPinTransition`, `applyDefaultTransition`); a
  contradiction refuses the conversion with `409 connection_additions_conflict`. It takes the
  organization's governance key exclusively, which organization writers take shared, so none misses the
  new team space; creating a team space does the same.

**Answers and audits.** The organization's pin `PUT` answers its `GET`; its `DELETE`, and both default
writes, add `schedules_disabled_count`. A `connection_pinned` problem names the setting to edit:
`layer` (`admin_pin`, `org_default`), `level`, `space_id` and, for a pin, `agent_package_id`; a
connection list row carries `locked_by` / `locked_by_level`. Audits:
`integration.organization_pin.upserted` / `.deleted` and
`integration.organization_default.upserted` / `.deleted` (no space id); a space's own keep
`integration.pin.*` and `integration.org_default.*` (the stored name of a space's default).

**Resetting spaces.** `POST /api/org-integrations/{scope}/{name}/default/reset` and
`…/pins/{agentPackageId}/reset` take `{ space_ids }` (non-empty, unique) and delete each named
space's own default or pin as its delete door does, all in one transaction, answering the `GET` of the
same path plus `schedules_disabled_count`. A space the caller does not see is `404`, one lacking
`integrations:configure` `403` (the `can_reset` of `overrides`), a conflict `409`, with nothing
written. Each space is audited as its delete door does; one with nothing of its own is left alone.
These are not organization-wide writes, but no confined credential holds `integrations:configure`
(`403`), and a chat bearer bound to spaces sees none (`404`).

### Sharing into spaces

A share is one row per (connection, space) in `integration_connection_shares`; foreign keys cascade
with either. Who added it is in the audit trail (`integration.connection.access_changed` plus
`space_entered` / `space_left`), not on the row. A share grants use in S, by its runs and by
credential-proxy calls outside a run from a caller holding `credential-proxy:call` there, never the
secret.

- Triggers refuse a share of an end-user's connection (`ics_end_user_not_shared`) and of a
  space-scoped row outside its space (`ics_space_shares_own`), on the table
  (`ics_share_invariants`) and on the connection (`ics_connection_keeps_shares`). The service refuses
  both first with a named 4xx (`assertConnectionShareable`, `shareConnection`).
- Only the owner adds a target: a space of the organization they reach
  (`409 connection_owner_without_access`) where they hold `integrations:connect`; a target that blocks
  user connections for the integration also needs `integrations:configure` there.
- The owner removes any share. An `integrations:configure` holder removes only the share into the
  space the request comes from (`409 connection_pinned` while a pin or default there names the row).
- Targets are added and removed with `PUT` (idempotent, 204) or `DELETE` on
  `/api/integrations/{packageId}/connections/{connectionId}/shares/{spaceId}` or its
  `/api/me/connections/…` twin.
- The label is edited with `PATCH` on either connection path. An org-scoped row is renamed by its
  owner alone; a governor renames only a row scoped to their space. Labels are unique per owner,
  `(org, scope, integration, owner)`; equal labels of two owners in one bound set are told apart by the
  resolver (` (2)`, in set order).
- A space-bound credential changes only that space's share, renames only that space's rows and cannot
  delete an org-scoped row. Any delegated credential reconnects only a row scoped to the space it acts
  in (403 otherwise): a reconnect replaces the secret behind every space the row serves, and a fields
  reconnect needs no human. An org-scoped row is reconnected by its owner's own session.
- The owner reads every credential-proxy call made with the row
  (`GET /api/me/connections/{connectionId}/calls`); an `integrations:configure` holder reads those made
  in their space (`GET /api/integrations/calls`). Coverage of that journal:
  `INTEGRATIONS_RUNTIME.md`, "AFPS Integrations — platform credential proxy".

### All team spaces

On an org-scoped connection they own, an organization owner or admin acting as a user principal may
turn `all_team_spaces` on with `PUT …/connections/{connectionId}/access`
`{ all_team_spaces, space_ids }` (integration and `/me` doors; the body is the whole access, answered
200).

- The credential must allow `integrations:connect` and `integrations:configure`. Turning it off narrows
  the owner's own consent and needs neither.
- Turning it on deletes every share (the axis stands alone: `400 validation_failed` on `space_ids`).
  Reach is computed at read time (`sharedInto`): a team space is shared into when it has a share row
  **or** the flag is on and the space is a team space of the organization that the minting client
  reaches. A space created or converted later is covered with no write; narrowing the client drops one
  with no write.
- Item `PUT` / `DELETE …/shares/{spaceId}` of a covered space answer `409 space_covered_by_axis`.
  Turning the flag off keeps only the spaces `space_ids` names; no covered space becomes a share. The
  one case where covered spaces are written as shares is the platform taking the flag off an owner who
  lost the right to hold it (`materializeTeamAxis`).
- Personal spaces are never a sharing target.
- Audit: `integration.connection.access_changed` in the connection's space (the organization for an
  org-scoped one) and `space_entered` / `space_left` in each space it began or stopped serving. In a
  space it stops serving, the other actors' schedules naming the connection are disabled. Where the
  owner's own use no longer reaches it either, so are theirs, and it leaves their pins there.
- Demotion below admin or departure clears the flag, under the connection lock order, so a re-invite
  cannot restore it. Policy and role changes take the organization row lock.

### Access loss and deletion

- An owner who stops reaching T (removed, demoted, T closed, or left the organization) loses the share
  into T only, in the same transaction, and other actors' schedules of T naming the row are disabled
  (`connection_unshared`, `unshareConnectionsOfOwnersWithoutAccess`, `services/space-members.ts`).
- Deleting a space withdraws it from every share, nulls `origin_space_id` and cascades its
  space-scoped rows. Nothing refuses it: a client deleted with its home reaches no other space, so the
  connections it minted serve that space alone, and their pins and org defaults go with it.

### Model credentials follow another rule

A connection carries an identity, so it is never bound automatically to someone else's. A model
credential (`model_provider_credentials`) carries billing: a model bound to an organization credential
is paid by the organization whoever calls, and a model the organization leaves unbound is paid by each
caller's own personal credential, never another member's. See `MODEL_ALIASES.md`, "Who pays".

## Delete cascade

`deleteSpace` (`apps/api/src/services/spaces.ts`) runs the whole teardown in one transaction:

1. **Lock** in the order stated in the header of `apps/api/src/services/oauth-clients.ts`: the
   organization row, the space's `space_packages` rows, then the space row `FOR UPDATE`, which stops a
   concurrent insert from being cascade-deleted without a deletion job.
2. **Refuse** the default space (`409 default_space_not_deletable`), a personal space for any caller
   but the sweeper, a space with a run in progress, and a space that homes packages
   (`409 space_homes_packages`, naming them; `packages.home_space_id` is `ON DELETE RESTRICT`: move
   them with `PUT /api/packages/{scope}/{name}/home`).
3. **Detach the conversations** that originate there (`chat_sessions.space_id` nulled, limit dropped):
   they outlive it.
4. **Enumerate the owned storage** before the cascade removes the rows naming it: `files`, `uploads`
   and every run's workspace, each a `storage_deletion_jobs` row with reason `space_deleted`.
5. **Account the bytes**: the freed `files.size` sum is taken off `organizations.files_bytes_used`
   under the organization lock.
6. **Read the shares the space holds**, which the cascade drops; they are returned for the
   `share_removed` audit (`reason: space_deleted`).
7. **Delete the row.** Postgres cascades the rest.

**Package artifacts are not enumerated**: the cascade drops only placements of packages homed
elsewhere. The packages stay owned by the organization and are purged by `deleteOrganization`.

Every foreign key to `spaces` cascades, except these (`packages/db/schema-catalog.txt` holds the whole
list: `grep 'REFERENCES spaces'`):

| Column                                    | On a space delete                                |
| ----------------------------------------- | ------------------------------------------------ |
| `packages.home_space_id`                  | restrict: the delete is refused above            |
| `chat_sessions.space_id`                  | no action: detached above                        |
| `integration_connections.origin_space_id` | set null                                         |
| `audit_events`, `connection_calls`        | **no foreign key**: the value outlives the space |

### Columns that may be NULL

Some space columns are nullable because the row can be scoped at either level.

- `webhooks` and `oauth_clients` tie a discriminator to the id with a CHECK. `webhooks` requires
  `(level = 'org' AND space_id IS NULL) OR (level = 'space' AND space_id IS NOT NULL)`
  (`packages/db/src/schema/webhooks.ts`). `oauth_clients` carries the three-way `org` / `space` /
  `instance` version of it (`packages/db/src/schema/oidc.ts`).
- `integration_connections` has no discriminator: `space_id IS NULL` is the org-scoped row.
- `integration_oauth_clients` has no space column ([OAuth clients](#oauth-clients)).
- `audit_events.space_id` is nullable for another reason: it is not a foreign key at all
  (`packages/db/src/schema/audit.ts`), the same denormalised posture as `org_id`. `ON DELETE SET
NULL` would blank the attribution of every historical row the moment a space is deleted.

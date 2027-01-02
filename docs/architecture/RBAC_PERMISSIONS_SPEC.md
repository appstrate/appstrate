# RBAC & permissions

Who may do what, where. Two layers, one vocabulary:

- **Organization roles**: a fixed set (`owner`, `admin`, `member`, `guest`). They govern the
  organization itself: membership, billing, the catalog of spaces, org-wide infrastructure (models,
  credentials, OAuth clients). Not customizable.
- **Space roles**: a bundle of space-level permissions, assigned per `(space, user)`. Five presets
  ship with the platform (`admin`, `builder`, `operator`, `runner`, `viewer`), and an organization
  may define its own bundles. This is where granularity lives.

A space is the **unit of access**, not only of scoping. "Who can see this agent" is answered by "who
is a member of its space". There is no per-resource ACL (§13).

A request's effective permissions are the caller's org-role permissions plus the permissions of their
role in the current space, intersected with the credential's ceiling (API-key scopes, OIDC scopes).
Every guard is one `Set.has("resource:action")`.

> **Scope.** This document describes this repository. The billing half of §10 (billing managers, the
> billing contact, the Stripe customer email) lives in `packages/module-billing`, loaded only when
> `MODULES` names `@appstrate/module-billing`. Without it, no module declares `principalPermissions`
> and that surface resolves to nothing. Open items are in §12.

**Product terminology** (English / French):

| Term                                     | Meaning                                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Users / Utilisateurs**                 | Everyone belonging to an organization, guests included, whatever their organization role.                            |
| **Members / Membres**                    | Users who have access to a space, through an explicit assignment or implicit membership.                             |
| **Standard user / Utilisateur standard** | The display label of the organization role `member`: one role, not the collective name for the organization's users. |

Identifiers keep their names: `member`, `org_members`, `space_members`, `members:*` and the API
paths. An implicit space member is a member even without a `space_members` row.

Related: `SPACES.md` (space resolution on the wire), `/SECURITY.md` §Layer 5 (permission guards, at
the repository root), `/docs/NO_TRANSITIONAL_CODE.md` (migration doctrine).

## 1. Decisions

| #   | Question                      | Decision                                                                                                                                                                                                                                             | Why                                                                                                                                                                   |
| --- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | OSS or EE?                    | **All of it is OSS core**: org roles, space membership, visibility, the five presets (`SPACE_ROLE_PRESETS`) **and custom roles**. The `roles:*` permissions are the whole gate; no deployment feature sits on top.                                   | Presets without custom roles would be a permission model an organization cannot fit to itself. The billing module owns `billing` and gates nothing the platform owns. |
| 2   | `guest`?                      | **Yes.** An org role with no implicit space access: a guest sees exactly the spaces they were added to.                                                                                                                                              | It makes "organization users" and "space members" two different things. Without it every member sees every open space, and the space layer only nuances a role.       |
| 3   | Default space                 | Always `open`: every `member` is implicitly in it with the space's default preset. It cannot be `closed` or `private` (DB check).                                                                                                                    | An organization needs one place a new member lands.                                                                                                                   |
| 4   | Who edits custom roles        | **Org owner and admin only** (`roles:write`). Space admins **assign** roles in their space (`space-members:change-role`) within their own effective permissions, and never define them. Presets are code, not rows, and cannot be edited.            | A role definition edited by someone who does not hold every permission is a privilege-ceiling problem. Organization admins hold everything, so there is none.         |
| 5   | Resources spanning two levels | Each is classified in §3. Packages are authored **from a space**; webhooks split into `webhooks` (space) and `org-webhooks` (organization); `chat_sessions` carries a `space_id`; `integrations:configure` is separate from `integrations:install`.  | One name across both levels can only be gated by an ad-hoc role check outside RBAC. Splitting the name puts each half behind an ordinary guard.                       |
| 6   | Read-only reach               | There is no org `viewer`: read-only reach is org `guest` plus an explicit `viewer` row per space.                                                                                                                                                    | Read-only everywhere is a space concern. `guest` with explicit rows does not widen when a space is created later; `member` would grant the open-space default.        |
| 7   | Billing                       | **Not an org role.** `@appstrate/module-billing` owns **billing managers** (users granted `billing:*` through a generic per-principal hook) and a **billing contact** (an email, not necessarily a user, plus a CC list; the Stripe customer email). | Core carries no billing vocabulary, which a `billing` value in the `org_role` enum would break.                                                                       |

## 2. Why authorization is hand-rolled

Better Auth provides identity only — sessions, magic link, social, the OIDC provider
(`packages/db/src/auth.ts`). Its organization, admin and apiKey plugins are not used and
`createAccessControl` has zero occurrences: every rule below is this codebase's own, for the reasons in
§13.1.

---

## 3. The model

### 3.1 Two layers

```
Organization
├── org role per user      owner | admin | member | guest        (fixed)
├── space_roles            custom bundles of space-level permissions (org-defined)
└── Space
    ├── visibility         open | closed | private
    ├── default_role       preset applied to implicit members of an open space
    └── space role per user   preset (admin | builder | operator | runner | viewer) or custom
```

Every permission string belongs to exactly **one level**, org or space (§3.4). An org role grants
org-level strings only; a space role grants space-level strings only. The union is the caller's
effective set in that space.

### 3.2 Org roles

| Role     | Org-level grants                                                                                                                              | Space access                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `owner`  | everything, `org:delete` included                                                                                                             | implicit `admin` in every team space                                                |
| `admin`  | everything except `org:delete` and `org:update`                                                                                               | implicit `admin` in every team space                                                |
| `member` | `org:read`, `members:read`, `roles:read`, `spaces:read`, `models:read`, `llm-proxy:call`, `model-provider-credentials:connect`, module grants | implicit `default_role` in every **open** space; explicit rows elsewhere            |
| `guest`  | `org:read`, `spaces:read`, `models:read`, `llm-proxy:call`, `model-provider-credentials:connect`                                              | **explicit rows only**: no implicit membership anywhere, not even the default space |

**Who may change whose role** is a pure function (`packages/shared-types/src/member-role-policy.ts`):

- nobody manages themselves;
- an owner manages every other member, owners included, and alone may assign `owner`;
- an admin manages `member` and `guest`, and may assign `guest`, `member` or `admin`.

`owner` is reached only by changing the role of an existing member
(`PUT /api/orgs/:orgId/members/:userId`, targets `ORG_ROLES`). Invitations and OIDC `signupRole`
stay within `ASSIGNABLE_ORG_ROLES = ["guest", "member", "admin"]`. There is no transfer endpoint: a
transfer is a promotion, then the old owner leaves or is demoted by another owner.

**An organization has any number of owners, always at least one.**

- Every exit from the owner role (leave, removal, demotion) and every promotion takes
  `lockOrganizationRow` (`lib/db-helpers.ts`: `SELECT … FROM organizations … FOR NO KEY UPDATE`,
  which does not queue behind the `FOR KEY SHARE` of child inserts), then locks the target's
  `org_members` row. So the owner set has one writer at a time.
- Removal and demotion are acts of one owner on another, and the acting owner's row is read under
  that lock. An owner therefore always remains: these paths have no `last_owner` case.
- Leaving is the one exit that can empty the set. `leaveOrganization` counts the other owners in the
  same transaction; none left is **409 `last_owner`** ("promote another member to owner first, or
  delete the organization"). No other operation returns it.
- The service decides on the rows as they stand under the lock (404, 403 or 409); routes do not
  pre-read the membership.
- A role preview (§6.7) never reaches member management: its personas are `member` and `guest`,
  which the `members:*` guards refuse. Leaving has no `members:*` guard, so a leave sent under a
  preview removes the caller's **real** membership; the SPA disables the button during a preview.

**Owner changes and leaving need the first-party dashboard session.** Granting the owner role, acting
on an owner (promote, demote, remove) and leaving are **403** unless `authMethod === "session"` (§7):
API keys, OAuth delegates, MCP and CLI tokens alike, even for an owner. `principalKind === "user"` is
not enough, because self-registered MCP clients (DCR/CIMD) resolve to a `user` principal: a
prompt-injected MCP agent acting for an owner could otherwise seize or strip ownership, or walk its
user out of the organization.

**Leaving.** `POST /api/orgs/:orgId/leave` (`leaveOrganization`) lets any member leave (`204`), with
membership as the whole gate (no permission). It is the same exit as a removal (§3.6 Offboarding),
audited `org.member_left` (a removal is `org.member_removed`), `after: { orphanedSpaceIds,
revokedApiKeyIds }`.

**`space_members` never holds an owner or admin.** Their access comes from the org role, so an
explicit row is refused (409 `redundant_space_role`), and promoting a user to admin or owner deletes
their rows. The `org.member_role_updated` audit keeps the deleted rows as `revokedSpaceAssignments`
in `before`: a later demotion does not restore them, and drops the user to implicit membership.

### 3.3 Space roles

**Presets** are constants in `apps/api/src/lib/permissions.ts`, beside the org matrix, not rows. A
new space-level permission joins its presets in the commit that adds it, with no data migration.
Whether a role shows the Studio is not a permission but a **display attribute** of the role (every
preset shows it; `space_roles.shows_studio` for a custom role, default `true`); see §8.

| Preset     | Intent                               | Grants                                                                                                                |
| ---------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `admin`    | run the space                        | every space-level permission                                                                                          |
| `builder`  | author and operate                   | everything except `space-settings:*`, `space-members:*` and `api-keys:*`                                              |
| `operator` | use what is built                    | listed below                                                                                                          |
| `runner`   | launch what is built, see only yours | listed below                                                                                                          |
| `viewer`   | look                                 | the `:read` actions of `operator` (not `api-keys:read`, `space-members:read` or `webhooks:read`, which are `admin`'s) |

- `operator`: `agents:read`, `agents:run`, `skills:read`, `runs:read`, `runs:cancel` (own runs only:
  `runs:read-all` is `admin` / `builder`), `files:read`, `schedules:read`, `persistence:read`,
  `integrations:read`, `integrations:connect`, `integrations:disconnect`, `credential-proxy:call-own`
  (own connections, outside a run; `credential-proxy:call` is `admin` / `builder`), `end-users:read`,
  `end-users:write`, `chat:read`, `chat:write`, `mcp:read`, `mcp:invoke`.
- `runner`: `agents:run`, `runs:read`, `runs:cancel` (own runs only), `files:read`,
  `persistence:read`, `integrations:read`, `integrations:connect`, `integrations:disconnect`,
  `chat:read`, `chat:write`, `mcp:read`, `mcp:invoke`. It has **no** `agents:read`, `skills:read`,
  `schedules:read`, `end-users:*`, `runs:read-all` or any `:write`: a runner launches what someone
  else built and never reads its content.

The presets are a lattice, not a chain: `viewer ⊂ operator ⊂ builder ⊂ admin` and
`runner ⊂ operator`, but `runner` and `viewer` are **incomparable**. `SPACE_ROLE_PRESETS` is a display
order; "stronger than" is computed from the matrix (`presetsStrictlyStrongerThan`), which a module's
`presets` list must be upward-closed under (§3.5).

**Custom roles** are rows of `space_roles` (§5): an org-scoped `key`, a display name, and
`permissions text[]`.

- They hold space-level strings only, checked at write against the loaded vocabulary (core plus
  modules declaring `level: "space"`). An unknown string is a 400 naming it, as `validateScopes` does
  for API keys. One that becomes unknown later (module unloaded) is ignored at resolve time.
- A role must **read what it acts on**: an action needs its resource's `R:read` when the resource has
  one, because every page it opens loads something first. A missing read is a 400 naming each one,
  never a silent widening.
- Core exceptions are one table, `READ_REQUIREMENT_OVERRIDES` (`lib/permissions.ts`), each commented
  with its route; module resources have none. For example, `agents:run` needs a runs read
  (`runs:read` or `runs:read-all`), not `agents:read`: a launch is read back as a run, and a `runner`
  launches agents it cannot read. `end-users:write` and `api-keys:create` have no exception: they work
  alone over the API, but custom roles serve dashboard users, whose pages list first.
- Adding a `read` action to an existing resource needs a script widening stored roles.

**Scheduled runs** re-resolve their user's space role at every fire and need `agents:run`. Revoking
the explicit membership, closing an implicitly accessible space or removing that permission disables
the schedule and records a failed run. End-user schedules keep their pinned-space identity check.

**A schedule's actor splits its governance.** `schedules:write` / `schedules:delete` cover schedules
running as the caller. One running as another identity runs every fire with that identity's reach,
every connection included, so naming such an actor, and any write to such a schedule, takes authority
over the identity (`mayGovernScheduleActor`, `apps/api/src/routes/schedules.ts`):

- **another platform member**: an org role in `ORG_ROLES_WITH_FULL_ACCESS` (`owner`, `admin`) on the
  user's own credential (`callerOrgRole`: the role pinned at admission, or a view-as persona's). An
  API key or third-party OAuth client is refused. A `builder`, a custom role and a space `admin` whose
  org role is `member` get `403 forbidden`.
- **an end-user of the space**: whoever may already borrow one. That is an API key, through
  `Appstrate-User`, and a caller holding `api-keys:create` in the space, who could mint that key. A
  `builder` holds no `api-keys:*`, so it gets `403 forbidden`.

The refusal carries `param: actor` on creation and on a `PATCH` changing the actor, asked before the
membership lookup so a refused caller cannot probe who is a member. A `PATCH` (enable and disable
included) or `DELETE` of a schedule already running as such an identity is refused before the body is
read, with no `param`. The member a schedule runs as still writes it.

The SPA's actor picker (`ActorSelect`) lists other members to org owners and admins and end-users to
holders of `api-keys:create`; others are offered themselves and the field's starting actor. Schedule
views hide write controls the caller lacks. The server decides; the SPA only shapes the UI.

**Run visibility does not show an agent's imposed input values.** Without `agents:read`, responses for
runs of a registered agent hide the input (launch, lists, cancellation, long polling), which also
protects past values after locks change or an agent is reactivated. The person's own words are the
exception: `runs.authored_fields` records the top-level fields they gave from the dashboard, and on
their own run they are served those and nothing else (`readableInput`, `services/state/runs.ts`). It is
NULL, hence `input: null`, for every other caller: an API key, an MCP client, the CLI, an application,
a chat message, a schedule, a parent run.

One rule says which fields are theirs (`resolveParameters`, `services/request-resolution.ts`): those
given another value than the one the field had without them. The form of a re-run sends every value once
one is changed, so the request alone does not tell. That value is the one of the run they replay
(`rerun_from`), else the default in force: the author's, the space's or the organization's. A field left
as the replayed run had it keeps that run's record: theirs if they gave it there, nobody's if it is
another person's run or records none. It is no oracle on a default, which the form shows, nor on a
locked field, which no launch may send. A replay of one's own run confirms a guess: a field they are not
shown, sent with the value it had there, reads as not theirs. Continuing that run can tell more
(`RUN_TREES.md`).

**The message of a run follows its own rule**
([AGENT_MESSAGE.md](./AGENT_MESSAGE.md#who-reads-what)): without `agents:read`, a person reads only the
one they wrote themselves, from the dashboard. Of any other, they are told that there is one
(`message_withheld`), and its files are missing from their gallery and counts too. The history an
application reported is withheld from them, and told, even beside a message they read. The names of its
files are given to who launched the run only, an upload's name being its creator's alone (`FILES.md`,
"Capability matrix"). A schedule serves the message and the input it holds to whoever reads schedules
(`schedules:read`), without `agents:read`, while a run of it withholds both.

The transcript's `user` message stays withheld: it mixes those words with the rest. Inline inputs stay
visible, and execution and server-side reruns keep the full stored input. `rerun_from` hands that input
to a new run, so replaying a run another launched takes `agents:read` beside `runs:read-all`, and
replaying one's own takes a right to read runs (`continuesRun`, `lib/run-visibility.ts`).

### 3.4 Permission vocabulary by level

The level of each core resource is declared once, `CORE_RESOURCE_LEVELS`
(`@appstrate/core/permissions`), and a unit test checks every `CoreResource` has one.
`SPACE_LEVEL_PERMISSIONS` / `ORG_LEVEL_PERMISSIONS` derive from it and type the presets and the
custom-role validator: a preset listing an org-level string is a TypeScript error.

**Org-level** (granted by org roles):

| Resource                     | Actions                                   | Notes                                                                                    |
| ---------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `org`                        | `read`, `update`, `settings`, `delete`    | below                                                                                    |
| `members`                    | `read`, `invite`, `remove`, `change-role` | the who-manages-whom policy (§3.2) is a second layer                                     |
| `roles`                      | `read`, `write`, `delete`                 | custom space roles; `write` / `delete` are owner and admin                               |
| `spaces`                     | `read`, `write`, `delete`                 | `read` = list, filtered (§6.3); `write` = create                                         |
| `models`                     | `read`, `write`, `delete`                 | org-wide infrastructure                                                                  |
| `model-provider-credentials` | `read`, `write`, `delete`, `connect`      | below                                                                                    |
| `llm-proxy`                  | `call`                                    | `/api/llm-proxy` is not space-scoped, metered per organization; member and guest too     |
| `org-integrations`           | `configure`                               | below                                                                                    |
| `org-agents`                 | `configure`                               | an agent's organization-level settings (`SPACES.md`); never API-key-grantable            |
| `oauth-clients` (oidc)       | `read`, `write`, `delete`                 | owner and admin; `oauth_clients.space_id` is an oidc detail, the permission is org-level |
| `access-grants` (oidc)       | `read`, `delete`                          | owner and admin; never API-key-grantable                                                 |
| `org-webhooks` (webhooks)    | `read`, `write`, `delete`                 | the `level = "org"` half of webhooks                                                     |
| `billing` (module-billing)   | `read`, `manage`                          | §10                                                                                      |

- **`org`**: `update` is the name and slug, owner only (`PATCH /api/orgs/:orgId`). `settings` is
  `PATCH /api/orgs/:orgId/settings`, owner and admin. Two permissions because the audiences differ.
- **`roles:read`** is held by every org role but `guest`. A delegated space administrator, a guest
  included, uses the filtered space catalog instead (§6.4).
- **`model-provider-credentials`**: `write` / `delete` manage organization credentials; `connect`
  manages one's own personal ones (§3.7), granted to member and guest. A personal key spends its
  holder's money and never picks the model. Not in API-key or end-user OIDC scopes (§7).
- **`org-integrations:configure`** governs any access change of an integration OAuth client that has
  or gets an organization axis (`all_team_spaces`), and the organization's default client
  (`routes/org-integrations.ts`). It also writes and lifts the organization's connection block, which
  takes a credential acting org-wide (`configuresOrgIntegrations`). Session-only, never
  API-key-grantable. Its holder sees every client of the organization, including one no space it sees
  reaches (`404` for others). Per-client rules: `clientActions` and `accessChangeRefusal`
  (`services/oauth-clients.ts`); a system integration's client must reach some space.

**Space-level** (granted by space roles; rows carry `space_id`):

| Resource              | Actions                                                                                          | Notes                                            |
| --------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| `space-settings`      | `write`                                                                                          | preset `admin` only; below                       |
| `space-members`       | `read`, `invite`, `remove`, `change-role`                                                        | preset `admin` only                              |
| `agents`              | `read`, `write`, `configure`, `delete`, `run`, `share`                                           | below                                            |
| `skills`              | `read`, `write`, `delete`, `share`                                                               | `write` also activates a skill in a space        |
| `integrations`        | `read`, `write`, `delete`, `install`, `uninstall`, `configure`, `connect`, `disconnect`, `share` | below                                            |
| `connection-requests` | `read`, `write`                                                                                  | presets `admin` and `builder`; below             |
| `runs`                | `read`, `read-all`, `cancel`, `delete`                                                           | below                                            |
| `files`               | `read`, `delete`                                                                                 | the per-file container ACL also applies          |
| `schedules`           | `read`, `write`, `delete`                                                                        | actor governance in §3.3                         |
| `persistence`         | `read`, `delete`                                                                                 |                                                  |
| `end-users`           | `read`, `write`, `delete`                                                                        |                                                  |
| `api-keys`            | `read`, `create`, `revoke`                                                                       | preset `admin` only; a key is space-bound (§7.1) |
| `credential-proxy`    | `call`, `call-own`                                                                               | below                                            |
| `webhooks` (webhooks) | `read`, `write`, `delete`                                                                        | the `level = "space"` half                       |
| `chat` (module-chat)  | `read`, `write`                                                                                  | organization-scoped (§5), dashboard session only |
| `mcp` (mcp)           | `read`, `invoke`                                                                                 | `viewer` holds `read` only                       |

A chat acts in a space only where `chat:write`, `chat:read` and `mcp:read` all hold (`SPACES.md`,
"Chat across spaces").

#### `space-settings:write`

It covers `PATCH /api/spaces/:id` (name, settings, visibility, default role, icon, colour and
`credential_proxy_open`; a personal space takes none of them: `409 personal_space_immutable`) and the
space's authentication configuration, `/api/spaces/:id/smtp-config[/test]` and
`/api/spaces/:id/social-providers/:provider`, reads included: nobody reads a space's mail relay
without administering it.

#### `agents`

- A package row is org-scoped. Its content is read by a caller holding `read` in a space where it is
  placed, whatever space the request comes from (§6.8).
- `configure` also gates activation, configuration and deactivation of an agent in a space
  (`POST /api/spaces/{id}/packages`, `PATCH` / `DELETE /api/spaces/{id}/packages/{scope}/{name}`):
  activating decides which space runs an agent, not who authors it.
- A draft, its versions and its identity are governed by the agent's **home** space alone (§6.9).
- `run` also grants a summary of three reads: the agent list, the agent detail and the resolved model
  the launch form reads (`GET /api/agents/{scope}/{name}/model`). The summary carries `input`,
  `output`, the enforced timeout and `dependencies.integrations` (a launcher connects the accounts and
  holds `integrations:connect` for it), but no manifest, prompt, history or `dependencies.skills`
  (absent, not empty). Every other agent route needs `read`.
- Composing an inline agent (`POST /api/runs/inline`, `/api/runs/inline/validate`,
  `POST /api/runs/remote` with `source.kind: "inline"`) is no grant of its own: it needs `write` **and**
  `run`, so `admin` and `builder` compose and `operator` and `runner` do not.

#### `integrations`

- `configure` covers the OAuth clients of integrations homed in the space: create, edit, delete and
  access without an organization axis, chosen spaces included, plus a space's choice of default
  client. Holding it in a chosen space alone changes nothing, and the integration's governor needs
  only to see a space to choose it (an unseen added space is `404`).
- It also covers the space's reads of the credential proxy's call journal
  (`GET /api/integrations/calls`, `GET /api/integrations/{packageId}/usage`, and with `agents:read`,
  `GET /api/integrations/{packageId}/unused-access`); their organization twins read each space under
  the same permissions. A call's agent and actor are named only to holders of `runs:read-all`.
- A client with an organization axis, and every client of a system integration, is governed by
  `org-integrations:configure`.
- Moving an integration's home (`PUT /api/packages/{scope}/{name}/home`) moves the governor of its
  clients, so it needs `configure` in both homes.
- `configure` is session-only and never API-key-grantable, so a key cannot use it even when its
  creator holds it.
- `install` / `uninstall` are the activation permissions of this type; the act is called activate /
  deactivate (§6.10). The strings keep their spelling because role rows and API-key scope lists carry
  them: renaming a grant is a data migration.

#### `connection-requests`

Asking members of a space to connect an integration with a scope set, and following the answers
(`/api/connection-requests`; `GET …/recipients` lists who can be asked). A recipient answers with
`integrations:connect` (`GET …/received`, `POST …/{id}/decline`), and a request only goes to members
who hold it there. Never API-key-grantable. Creating and cancelling need a cookie session
(`requireDashboardSession`) and are kept out of the MCP catalog, because a request notifies people.

#### `runs`

- `read` shows the runs the principal launched, its own schedules' included. `read-all` widens to
  every run of the space: colleagues', end-users' and runs with no actor. `admin` and `builder` hold
  `read-all`; `operator` and `viewer` do not; a custom role may grant it.
- Neither opens a chat message (a run with `message_session_id`), which its conversation's author alone
  reads ([CHAT.md](./CHAT.md#a-message-is-a-run)).
- `cancel` gates the action, and visibility gates which rows: a run the caller may not read is 404,
  never 403.
- `delete` gates bulk deletion of an agent's runs (`DELETE /api/agents/{scope}/{name}/runs`, which also
  needs `read-all`, having no row to filter) and the debug log lines of the realtime run stream. A
  role holding it needs a runs read.

#### `credential-proxy`

It guards `/api/credential-proxy/{proxy,tools,tools/call,connections}` and the authenticated
`POST /api/integrations/{packageId}/discover`.

- `call`, outside a run (no `X-Run-Id`): the connections usable in the space, own and shared into it,
  through the resolver's cascade without pins, organization defaults included. For a run
  (`X-Run-Id`): the actor's own in-flight remote run (`requireCallerRun`), reaching what it bound.
- `call-own`, outside a run only, and the caller's own connections only. An integration under an
  enforced org default answers `403 call_permission_required`; a call for a run is refused.
- `call` implies `call-own`: every permission set is closed under that
  (`withImpliedPermissions`), so routes guard on `call-own`. The base name is the wide one, unlike
  `runs:read` / `runs:read-all`, because a published permission name never changes meaning.
- An unauthenticated integration binds no connection, so either permission reaches it outside a run.
  Neither depends on `agents:run`.
- `admin` and `builder` hold `call`; `operator` holds `call-own`; `runner` and `viewer` neither. A
  custom role may grant either, and an API key carries each from a creator who holds it (§7.1).

**Direct access is a barrier above the grants.** A space admin (`space-settings:write`) who sets
`spaces.credential_proxy_open = false` closes every door above outside a run, the listing and call of
unauthenticated integrations included (not the editor's sync of an unauthenticated server). Each
answers `403 credential_proxy_closed` whatever the caller holds, organization owners and admins
included, because `reachOutsideRun` (`services/credential-proxy/access.ts`) reads the space, not the
role. The MCP module derives its two integration tools from the same function
(`reachOutsideRunIfPermitted`); withheld by the space, they are explained (`get_me`,
`credential_proxy_closed`) rather than refused as a missing grant. Calls for a run and platform runs
are unaffected. A personal space refuses the setting (`409 personal_space_immutable`).

### 3.5 Module contract

`ModulePermissionContribution` (`packages/core/src/module.ts`) is a discriminated union on `level`,
because one `grantTo: OrgRole[]` cannot express a space-level grant.

```ts
type ModulePermissionContribution = {
  resource: R;
  actions: readonly Action[];
  level: "org" | "space";
  /** level: "org" — org roles that hold every listed action. */
  grantTo?: ReadonlyArray<OrgRole>;
  /** level: "space" — presets that hold every listed action. */
  presets?: ReadonlyArray<SpaceRolePreset>;
  apiKeyGrantable?: boolean;
  endUserGrantable?: boolean;
};
```

`level: "org"` requires `grantTo` and forbids `presets`; `level: "space"` the reverse. The type and
boot both enforce it. Every contribution declares its level: there is no default, and `grantTo` on a
space entry is refused (`NO_TRANSITIONAL_CODE.md` §1). Two more rules are boot errors:

- `presets` must be **upward-closed** under the preset lattice (§3.3): naming a preset also names every
  preset that grants a superset of it, or a stronger role would hold less than a weaker one.
  `runner` and `viewer` are incomparable, so a read may go to `viewer` without `runner`, and an action
  to `runner` without `viewer`.
- A preset granted an action on a module resource that has a `read` action must be granted that `read`
  too (§3.3, with no exception), so no preset is the dead end a custom role is refused as. It is judged
  against every space string the module declares, granted to a preset or not.

A second surface, `principalPermissions`, lets a module grant **org-level** strings to a specific user
rather than to a role. `module-billing` uses it for billing managers (§10); signature and caching in
§4.2.

### 3.6 Personal spaces

A personal space ("Mon espace") is the private workshop of one member: one per member per
organization, `visibility = 'private'`, never the default space. `spaces.owner_user_id` names that
member. It is a property of the row, not a role or a feature flag, held by three DB CHECKs
(`spaces_personal_is_private`, `spaces_personal_not_default`, `spaces_orphaned_is_personal`) and a
partial unique index (`uq_spaces_org_owner`).

#### Who the space resolves for

`resolveSpaceRole` reads that column **first**, before the org role:

- anyone but the owner resolves to `null`, organization owners and admins included, and every caller
  renders that as **404**;
- an owner who is an org `owner` or `admin` holds `admin`;
- any other owner holds the **chosen role**: their own override, else the organization's
  `personal_space_role`.

The fourth argument, `callerId`, is the user whose personal space is reachable.
`callerPersonalOwnerId` (`lib/view-as.ts`) is the single answer to who that is: the user of a `user`
principal, whatever the transport (§7). It is `null` for a **delegate** (an API key carries its
creator's authority, not their privacy), an **end-user** and a **role preview** (a persona has no
personal space, and `X-View-As` naming one is `400 invalid_view_as`). `applySpacePermissions` also
refuses a personal space (404) to a principal with no org role, such as an OIDC end-user token, which
would otherwise keep its strategy's fixed permissions there.

`packageAccessSpaces` filters personal spaces in SQL too (`owner_user_id IS NULL OR
owner_user_id = $caller`): there is one per member, and filtering in TypeScript would grow every
catalog read with the headcount.

#### What the owner holds

The chosen role gets a floor and, for a guest, a ceiling:

- a `member` short of `admin` holds it plus the four deletes (`PERSONAL_CAP_DELETE_PERMISSIONS`:
  `agents:delete`, `skills:delete`, `integrations:delete`, `schedules:delete`), so nothing already
  there becomes impossible to stop or remove;
- a `guest` holds it **intersected with `operator`**, plus the four deletes, always. A default of
  `admin` still gives a guest `operator`; a custom default with `shows_studio: false` hides the Studio
  from the guest too.

A guest is an external identity invited to **use** one thing (§3.2), so the ceiling keeps them from
authoring and launching arbitrary agents on the organization's LLM budget. The role held includes
`credential-proxy`: `call` for `admin`, `call-own` for `operator`.

**Ownership is the authorization for activation.** In their own personal space, the owner activates
and deactivates a package with none of the type's activation grants (`spacePackagePermission`:
`agents:configure`, `integrations:install` / `uninstall`, `<type>:write` for the rest).
`POST /api/spaces/{id}/packages` and `DELETE /api/spaces/{id}/packages/{scope}/{name}` skip the coarse
and the exact grant check there (`coarseSpacePackageGate`, `gateSpacePackageWrite`); requiring the
grants would mean an `operator` could never take up what somebody offered them. Three things are not
skipped:

- the catalog read, so a package the caller cannot reach is a 404 at home too;
- the placement, re-read under the share row's lock in `activatePackage`'s transaction;
- `configure`: `modelId` and `generation` on the placement `PATCH` spend the organization's LLM
  budget, so an `operator` switches an offered agent on and off and never chooses its model.

The `operator` role, whether a guest's or a member's under such a default, withholds the rest:

- no create, edit, publish, share, configure or compose. An inline run is
  `403 inline_run_not_allowed_in_space`, whose `active_in_spaces` names the caller's spaces that
  allow it;
- a plain launch runs the active agent's latest published version (`404 no_published_version` if it
  has none);
- an explicit draft launch is decided in the package's **home** (§6.10): `403 draft_not_writable` for
  a draft homed in the capped personal space, allowed for a shared agent's draft with write access in
  its team home.

Running, activating, deactivating, connecting and the deletes above stay.

The role is computed on every request, never stored, and read in the same statement as the space
(§4.4), joining `organizations`: no cache, and not `c.get("orgSettings")`, which token requests do not
carry. An open dashboard session keeps its cached permissions until its next `GET /api/spaces`.
Schedules are the exception: under a role without `agents:run`, each schedule of that space disables
itself at its next firing (`disabled_reason: actor_invalid`), and restoring the role does not
re-enable it.

#### The organization default and a member's override

The default is a role reference, `{ preset_role }` or `{ custom_role_id }`; absent means
`{ preset_role: "admin" }`. It is stored in two organization columns, the two shapes of
`space_members`, never both:

| Column                                     | Constraint                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `organizations.personal_space_preset_role` | CHECK `organizations_personal_space_preset_valid`: one of the five presets                      |
| `organizations.personal_space_role_id`     | composite FK `(personal_space_role_id, id)` to `space_roles (id, org_id)`, `ON DELETE RESTRICT` |

CHECK `organizations_personal_space_role_one_shape` keeps at most one of the two. The default is not a
key of `org_settings`: the settings wire projects it from the columns, and `updateOrgSettings` writes
one shape and clears the other in one statement. A custom default is resolved in the same statement as
the space (`PERSONAL_SPACE_DEFAULT_COLUMNS`, `personalSpaceDefaultOn`).

A member's or guest's own `space_members` row on their personal space overrides the default:

- it is written only by `PUT /api/orgs/{orgId}/members/{userId}/personal-space-role` and removed by
  its `DELETE` (`members:change-role`);
- the `PUT` refuses an owner or admin target (409 `redundant_space_role`);
- it survives a change of org role, except a promotion to owner or admin, which clears it in the same
  transaction. The audit records `personalSpaceRoleCleared`, and `revokedSpaceAssignments` never names
  the personal space.

`GET /api/orgs/{orgId}` gives a holder of `members:change-role` two fields per member (omitted for
others): `personal_space_role`, the override (`null` = none, and always `null` for owners and admins),
and `personal_space_default_role` (the reference plus a display `name`), the role the default alone
would give that member, guest ceiling applied. `GET /api/orgs/{orgId}/personal-space-role/impact`
takes a candidate default (exactly one of `preset_role` or `custom_role_id`) and tells what it would
stop.

A custom role named by the default or an override is share-locked while it is written
(`lockOrgSpaceRole`, `FOR KEY SHARE`). `deleteSpaceRole` locks it `FOR UPDATE` before counting its
holders, and answers **409 `role_in_use`** (`org_default: true` for the default,
`signup_assignment_count` for an OIDC client's `signup_space_assignments`).

#### What a personal space receives

Three things and nothing else:

- what its owner creates there (the package's home);
- what the deployment activates by default (system packages, and runtime-bound integrations);
- what it **derives** from the owner's team memberships (§6.10): a package or OAuth client reaching a
  team space where the owner holds `agents:run`.

The derivation is computed at read time and stored nowhere (`services/space-reach.ts`). A personal
space has no offer axis and takes no share: a share or access body naming one is
`400 validation_failed`, coded `personal_space`. Switching a derived package off at home is the
owner's decision, kept as a `space_packages` row with `placed_by_offer = true`, never a placement. A
person is never a share target, and connections never derive.

**OAuth clients of an integration homed in a personal space are the owner's alone**
(`loadVisibleClientRow`, `services/oauth-clients.ts`). Clients are governed by the integration's home
(§6.10), so `org-integrations:configure` gives no authority over them: every read and write on another
member's client is **404**, and so is the organization's list of that integration's clients, whatever
the client reaches. The owner keeps the governance of what touches no axis: edit, delete, choosing
spaces. Turning an organization axis on or off on such a client takes the organization's authority
**and** the home's (`accessChangeRefusal`), which only an owner who is also an organization
administrator holds.

A system integration has no home, so `org-integrations:configure` alone governs it.
`homeMoveRefusal` reads the same rule for both homes of a move.

#### Administrative acts

Owners and admins neither read nor write a personal space. They never need to: a package shared out
of a personal space is edited by its author, wherever it runs, because write authority is the home
space (§6.9). Two audited acts exist, for an **orphaned** space only (its owner left the organization):

| Route                                  | Permission                            | Effect                                                    |
| -------------------------------------- | ------------------------------------- | --------------------------------------------------------- |
| `POST /api/spaces/:id/convert-to-team` | org `spaces:write`, API keys refused  | makes it a team space; audit `space.converted_to_team`    |
| `POST /api/spaces/:id/sweep-now`       | org `spaces:delete`, API keys refused | runs the offboarding sweep on it now; audit `space.swept` |

`convert-to-team` takes `{ name }`, required and validated as on creation, and in one transaction
clears `owner_user_id` and `orphaned_at`. `visibility` stays `private` and no `space_members` row is
written: the former owner is no member and has no standing. Organization defaults and pins the space
lacks come into force there (`SPACES.md`, "Connections"). Nothing is withdrawn, since an orphaned
personal space derives nothing, so converting only widens what its members reach. The former owner's
assistant, conversations and their runs are erased in the same transaction, and a run in progress
refuses it ([`ASSISTANT.md`](./ASSISTANT.md#when-its-owner-leaves)).

`DELETE`, `convert-to-team` and `sweep-now` share one decision (`assertSpaceAdminAct`,
`services/spaces.ts`), which answers **404 before 409**, because a named 409 on someone else's live
personal space would confirm that the id is one:

| Target                                         | `DELETE`                           | `convert-to-team`, `sweep-now`    |
| ---------------------------------------------- | ---------------------------------- | --------------------------------- |
| team space                                     | proceeds                           | 409 `space_not_personal`          |
| the caller's own live personal space           | 409 `personal_space_not_deletable` | 409 `personal_space_not_orphaned` |
| orphaned personal space, caller owner or admin | 409 `personal_space_not_deletable` | runs                              |
| anything else                                  | 404                                | 404                               |

"The caller's own" is `callerPersonalOwnerId`, so an API key and a role preview are never the owner. A
live personal space is therefore never convertible: conversion keeps what a departing member built.

#### No non-human identity

Such an identity outlives, or never had, the one person the space exists for:

| Route                                                | 409 code                                |
| ---------------------------------------------------- | --------------------------------------- |
| `POST /api/api-keys`                                 | `personal_space_takes_no_keys`          |
| `POST /api/end-users`                                | `personal_space_takes_no_end_users`     |
| `POST /api/oauth/clients` (space-level, oidc module) | `personal_space_takes_no_oauth_clients` |

A key carries no user, so it would 404 on every request there. An end-user and an OAuth client would
point at a space that goes away with its one member. It is a 409 rather than a 404 because only the
owner reaches the space.

#### Write rules

- `owner_user_id` is no body field anywhere (`POST /api/spaces` is `.strict()`).
- `PATCH /api/spaces/:id` refuses **every** field, the name included: 409 `personal_space_immutable`.
  Each reader sees their own words for the space, drawn as its owner.
- `DELETE /api/spaces/:id` is 409 `personal_space_not_deletable`: it goes through offboarding.
- The `space_members` doors (`/api/spaces/:id/members…`) answer 409 `personal_space_has_no_members`.
  The one row a personal space holds is its owner's override, which has its own door (above).
- An invitation's `space_assignments` and an OIDC client's `signup_space_assignments` naming one are
  refused with a 400 at write, and skipped again at apply.

#### Provisioning

`provisionMember(tx, orgId, userId, role)` writes the membership row and the personal space in one
transaction, for invitation accept and OIDC auto-provisioning. Organization creation and first-boot
bootstrap go through `provisionOrg` (`@appstrate/db/provision-org`), which also creates the default
space. `ensurePersonalSpace` is one upsert on `uq_spaces_org_owner`, so concurrent provisions cannot
insert two. `GET /api/spaces` only reads.

#### Offboarding

Leaving (`leaveOrganization`) and removal (`removeMember`) share one exit, `removeMemberInTx`
(`services/organizations.ts`), under the ownership lock of §3.2. In that transaction:

- the `org_members` row, explicit `space_members` rows, notifications, run read marks and connection
  requests addressed to the member are deleted (a request with no recipient left goes too);
- their personal model credentials and pairings are deleted (§3.7);
- their API keys in the organization are revoked (`revoked_at`);
- their personal space is stamped `orphaned_at`;
- their schedules are disabled (`actor_left_org`), and the jobs dropped after commit;
- every connection they shared stops being shared (`unshareConnectionsOfOwnersWithoutAccess`), and
  schedules naming one are disabled. The rows stay, owned by them and usable by nobody else (§12);
- their OAuth tokens bound to the organization are **deleted** (`endOAuthAccessInOrg`,
  `services/oauth-token-revocation.ts`), never marked `revoked`: Better Auth treats a revoked refresh
  token presented again as stolen, and would delete every refresh token of that (client, user) pair,
  other organizations included.

For tokens, "bound to the organization" means:

- refresh and opaque access tokens of the organization's own OAuth clients;
- every MCP grant on its endpoints (`/api/mcp/o/<orgId>` and each space's): the endpoint is withdrawn
  from the tokens and the consent (a token covering another organization's endpoint keeps it), and the
  grant's watermark rises, so an MCP-bound JWT already issued is refused at its next request.

Two gaps remain, both bounded:

- a JWT of an organization-level client cannot be revoked server-side. The per-request membership
  check refuses it while the user is out; it would work again only on a re-invite within its TTL
  (1 h by default);
- token issuance does not take the membership lock, so a token minted concurrently with the exit can
  escape it. API-key creation does take it (`lockOrgMember`), so a key is either revoked with the rest
  or refused.

Deleting tokens also closes a silent re-join, since minting, refresh and introspection auto-provision
a member through an `allowSignup` client (§7.2). Signing in again interactively through such a client
does re-join. Tokens of instance-level clients with no organization audience are not revoked:
membership is re-checked on every use.

After the commit the service emits `onOrgMemberRemove(orgId, userId)`, so a module drops what it
granted to the pair (`@appstrate/module-billing` deletes the billing manager, §10). Apart from the two
gaps and the personal space, nothing the membership authorized revives on a re-invite.

#### The 30-day window and the sweep

For `PERSONAL_SPACE_GRACE_DAYS` (30) the orphaned space is listed to owners and admins with
`access: "none"` and `orphaned_at`, the one exception to `isSpaceVisibleTo`, so it can be converted. A
re-invite in the window clears the stamp and returns the space untouched. During the window a package
homed there and placed elsewhere is **writable by nobody**, on purpose: the alternative hands a
departed author's drafts to the organization the moment they leave.

Then the hourly `personal-space-sweeper`, or `sweep-now`, empties and deletes the space
(`emptyAndDeletePersonalSpace`). It refuses while a run is in progress. The former owner's assistant,
conversations, their runs and the inline runs of the space are erased first ([`ASSISTANT.md`](./ASSISTANT.md#when-its-owner-leaves)).
Then, for each package homed there:

- **placed elsewhere** (`isPlacedElsewhere`: a `space_packages` row in another space that is not an
  offer's own decision, or an organization offer): it is re-homed to the **default space**. Every
  space keeps its row and schedules keep firing; the new home's row is made the home's own, never an
  offer row (`normalizeHomeRow`). Builders of the default space may now write it,
  which is what "a package of the organization that belongs to no team" means;
- **placed nowhere else**: the package and its artifacts are deleted.

A row switched **off** saves a package as one switched on does. It keeps one placement predicate, and
it keeps a package an author shared with a colleague who had not switched it on yet.

`spaces.owner_user_id` is `ON DELETE RESTRICT`: deleting a user row fails (`23503`) until their
personal spaces are swept, rather than cascading private drafts away.

#### Not gated

Personal spaces are part of the core and have no feature flag. The billing module counts no spaces; a
space limit, if one is added, must count only `WHERE owner_user_id IS NULL`, or every member pays for
the feature.

### 3.7 Personal model connections

A model credential (`model_provider_credentials`) belongs to the organization when `owner_user_id` is
NULL, and to a member otherwise (deleted with the user). API keys and subscriptions (an `oauth2`
provider) follow the same rule: the auth mode decides how a credential is carried, not who owns it.

A credential is a **connection** of a model configuration (`model_configs`, `config_id`): models
belong to the configuration and are served by its connections. The endpoint belongs to the
configuration and is set by a `models:write` holder (`PATCH /api/model-configs/{id}`), so a personal
key only goes to a host an administrator chose.

**Who spends it.** Only a `user` principal (§7) pays with a personal credential, and only on a
configuration with `provided_by = 'members'`: the session, CLI and MCP instance tokens, a run
that acts for them (§7.4). `requestPayerUserId(c)` (`services/model-providers/credential-chain.ts`, over
`isUserPrincipal`) is the one answer, read by every model door. API keys, third-party OAuth tokens
(`delegate`), end-users and schedules spend organization credentials only, whatever the org role. The
chain: `MODEL_ALIASES.md`, "Who pays".

**Visibility.** `read` lists every credential of the organization. Without it, a caller lists only
their own personal ones, never the built-in rows, and a delegate owns none. A hidden credential is 404.

**Creation.** Both doors, `POST /api/model-provider-credentials` (API key) and
`POST /api/model-providers-oauth/pairing` (subscription), take `owner_type` (`org` default, `user`):
`org` takes `write`, `user` takes `connect`. A pairing records the owner
(`model_provider_pairings.owner_user_id`) and its minter (`user_id`), and the redeemed credential gets
that owner.

**Redeem.** The redeem authenticates with the pairing token alone, so it judges the minter again,
under the membership lock and with their current role:

- a creation needs `write` (organization) or `connect` (personal); a reconnection needs the rule below
  on the credential as it then is;
- only the organization role counts: a permission held through a per-principal module grant (§4.2)
  counts at the mint, not at the redeem;
- the token is spent before the judgement, so a refusal is recorded
  (`model_provider_pairings.failed_at`), the minter's poll reads `failed`, and a retry needs a new
  pairing.

**Editing and deleting.** An organization credential is edited with `write` and deleted with `delete`.
A personal one (label, key, deletion) is changed by its owner alone, holding `connect` or `write`,
except that a `delete` holder may delete any personal credential. A row the caller may not edit is 404.

**Reconnection.** `POST /api/model-providers-oauth/pairing` with a `credentialId` reconnects that
credential and changes no owner (`owner_type` beside it is a 400). It takes `write` for an
organization credential, and ownership plus `connect` or `write` for a personal one whose
configuration is still provided by members. Otherwise 404.

**Policy.** `model_configs.provided_by` (`organization` default, or `members`) decides which side's
connections serve (`connectionFitsSide`); changing it takes `models:write`. Refusal codes and the
rules of each side: `docs/site/integrations/llm-models.mdx`. A guest holds `connect` because their own
key spends their own money, never the organization's, never chooses the model, and only pays on a
configuration provided by members. `MODEL_ALIASES.md` states the 30-second bound of a token a sidecar
already holds.

**Org exit.** Leaving or removal deletes the member's personal credentials and pairings in the exit
transaction (§3.6). A connection is no model's binding, so deleting one never waits on `org_models`.
Organization credentials stay, a subscription the member connected included, until someone deletes it
or its vendor revokes it (which flags it for reconnection).

## 4. Enforcement

### 4.1 Resolver

`lib/space-role.ts`:

```ts
type SpaceRoleRef = (
  { kind: "preset"; preset: SpaceRolePreset } | { kind: "custom"; role: CustomSpaceRole }
) & { within?: readonly Permission[]; plus?: readonly Permission[] };
// spacePermissions(ref) = (base ∩ within) ∪ plus — both the platform's own, never stored.

function resolveSpaceRole(
  orgRole,
  space,
  memberRow,
  callerId,
  personalDefault,
): SpaceRoleRef | null {
  // A personal space belongs to one member and to nobody else: ahead of the org role (§3.6).
  if (space.ownerUserId !== null) {
    if (space.ownerUserId !== callerId) return null;
    if (hasFullAccess(orgRole)) return ADMIN_ROLE_REF; // org owner or admin
    // Override, else the org default; a member's floor and a guest's ceiling on top.
    return personalSpaceRoleOf(orgRole, memberRow?.ref ?? personalSpaceDefaultRef(personalDefault));
  }
  if (hasFullAccess(orgRole)) return ADMIN_ROLE_REF;
  if (memberRow) return memberRow.ref; // explicit wins over implicit
  if (orgRole === "member" && space.visibility === "open")
    return { kind: "preset", preset: space.defaultRole };
  return null; // guest, or closed / private without a row
}
```

- `callerId` is passed explicitly at every call site, with no default: one would hand a key its
  creator's personal space.
- `personalDefault` is the organization's default, read in the statement that reads the space. It is
  `null` for a team space; an owner short of full access resolved without it throws.

The effective set in a space is `ceiling(orgPermissions ∪ spacePermissions(ref))`.

- `orgPermissions` = `ORG_ROLE_PERMISSIONS[orgRole]` ∪ module org-level grants ∪
  `principalPermissions(user, org)` (a `user` principal only, §7).
- `ceiling(S)` = `implied(S) ∩ implied(scopeCeiling)` when there is a scope ceiling (API-key scopes or
  the OIDC scope claim), else `implied(S)`. A cookie session has none. `implied` closes a set under the
  core implications (`withImpliedPermissions`: `runs:read-all` implies `runs:read`,
  `credential-proxy:call` implies `credential-proxy:call-own`).

A `null` role on a space-scoped route is **403 `not_a_space_member`** for an `open` or `closed` space
and **404** for a `private` one, which does not exist for that caller. It is the reasoning that answers
`agent_not_found` for an unreachable package instead of naming it (§6.9).

### 4.2 Pipeline

Four context keys carry the answer:

| Key              | Set by                                          | Value                                                        |
| ---------------- | ----------------------------------------------- | ------------------------------------------------------------ |
| `orgPermissions` | auth pipeline, once the org role is known       | org-level effective set                                      |
| `scopeCeiling`   | auth pipeline                                   | API-key `scopes`, OIDC scope claim; `undefined` for sessions |
| `permissions`    | auth pipeline, then `requireSpaceContext`       | org-level set at first; org ∪ space once the space is known  |
| `viewAs`         | `resolveViewAs`, before any `permissions` write | a validated role preview, which narrows both sets (§6.7)     |

`makePermissionGuard` reads `permissions` and nothing else. A route outside `SPACE_SCOPED_PREFIXES`
sees org-level permissions only, so a space-level string is never satisfied on an org route: a
`builder` cannot `agents:write` through a non-space path, because there is none.

`requireSpaceContext` resolves membership. For a caller with an org role and no role preview, the
membership join is also the space-in-organization check (`loadSpaceAccess` filters on the pair):

1. It reads the space row joined to the caller's `space_members` row, in one statement (§4.4).
2. It runs the resolver on that pair and writes `permissions`.
3. It sets `spaceRole` to the reference and `space` to the row that was judged.

An API key's pinned space goes through the same step, resolving the membership of the key's
**creator** (§7.1).

#### `principalPermissions`

A module member (not a hook) that grants org-level strings to a specific user:

```ts
principalPermissions?: {
  mayGrant: readonly string[];
  resolve(ctx: { orgId: string; userId: string }): Promise<readonly string[]>;
};
```

- Every declaring module contributes, and the answers are unioned, which neither dispatch mode of
  `ModuleHooks` offers.
- It is awaited once per request, for a `user` principal only (§7): the grant belongs to the human, so
  every transport that is them takes it. `mayGrant` may hold session-only strings only (never
  `apiKeyGrantable` or `endUserGrantable` ones), so a delegate's ceiling could not contain them.
- Each answer is filtered to the module's own `mayGrant`; an undeclared string is dropped and logged.
  A throwing resolver is logged and contributes nothing, so a billing outage cannot lock admins out.
- Results are cached (`@appstrate/core/cache`) under `(orgId, userId)` for 10 s. The module owns
  invalidation: its writes call `invalidatePrincipalPermissions(orgId, userId)`, one principal per
  call, which drops it on every replica through `pg_notify`. There is no org-wide form.
- `mayGrant` is validated at boot against the org-level vocabulary (core plus module `level: "org"`
  contributions) minus everything API-key- or end-user-grantable.
- With no module declaring it, the pipeline never reads the cache.

`GET /api/orgs` and `GET /api/me/orgs` expose the same union in `permissions`, through one helper
(`listCallerOrganizations`, `lib/principal-permissions.ts`, which returns `role` beside it).

#### The `/api/orgs/:orgId*` family

Its org is in the path, not in `X-Org-Id`, so it skips `requireOrgContext` and the pipeline's
permission step. `orgPathContext` (`middleware/org-path-context.ts`) stands in, mounted at the app
root ahead of the orgs router and every module router, after `apiKeyOrgScopeGuard` (the cross-org
pin). For session and `deferOrgResolution` callers it derives permissions from the membership row,
applies `scopeCeiling` and unions the principal grants; every other credential keeps the set the
pipeline wrote. A module mounting under `/api/orgs/:orgId/…` (oidc's `access-grants`) inherits it and
derives nothing: a second derivation from the membership row would overwrite the ceiling, letting an
API key scoped to `runs:read` act there with its creator's full org authority.

### 4.3 Guards

`makePermissionGuard(required)` has three façades: `requirePermission`, `requireCorePermission` and
`requireModulePermission`. A denial is audited once. There is no `requireAdmin()`, `requireOwner()` or
`requireOrgRole()`. The who-manages-whom policy runs inside the handler, after the guard.

A module mounting a space-level resource outside `SPACE_SCOPED_PREFIXES` must enter the space itself,
with `enterSpaceContext(c, spaceId)` from `@appstrate/core/permissions` (webhooks and oidc do).
Otherwise its guard never passes for a non-admin, which fails closed.

A by-id operation whose space comes from the row it loads wraps its terminal in
`withAuthorizedRow(loadAndAuthorize, act)`. The platform checks the row's space before the action runs
or reads a write body, which is how an MCP call is held to the space it was authorized for.

#### Deriving what each operation needs

The MCP surface must show a caller only what they can do. It derives that from the mounts, not from a
second list in the OpenAPI document, which would drift silently.

- Each guard stamps the permission it tests (`PERMISSION_REQUIREMENT_MARKER`); `requireAnyPermission`
  stamps `a|b`.
- `lib/route-requirements.ts` reads the stamps off Hono's route table, matching as Hono does (a prefix
  mount gates everything under it), and keys them by method and OpenAPI path template.
- Only a terminal handler serves an operation. The `/api/*` 404 and the SPA fallback are marked as not
  operations.
- A guard behind a space re-scope (`markSpaceRescope`, `requireSpaceFromParam` in `routes/spaces.ts`)
  applies in the space the **path** names, so it is reported apart and never filters what is shown.
- A handler deciding on the row it loads (a file ACL, a package's home, `requirePackageInOrg`)
  declares nothing: the row's refusal reaches the caller as the route's own error (§13.10, §13.13).
  `withAuthorizedRow` stamps its own marker (`AUTHORIZED_ROW_MARKER`).
- None of this moves the boundary. The guard decides; a derived requirement only decides what is shown.

Two checks keep it whole. `registerPlatformApp()` (`lib/platform-app.ts`) refuses to start when a
documented operation has no route serving it. `test/unit/modules/mcp/catalog-requirements.test.ts`
requires every `/api/` operation to name a permission or appear in its allowlist with the authority
standing in for a guard, and pins the hand-written predicates (`canReadRuns`, `canRunAgents`,
`canComposeInline`, the chat capabilities, the web chip) to the guards of the operations they stand
for.

### 4.4 One snapshot per decision

`resolveSpaceRole` takes three mutable inputs: `orgRole`, the space row (`visibility`,
`default_role`, `owner_user_id`) and the explicit `space_members` row. Read in separate statements,
they can pair states that never coexisted, and that pair can grant what no committed state did.

Example: a space is `open` with default `admin` and a member has an explicit `viewer` row. An
administrator closes the space, then deletes the row, expecting `viewer`, `viewer`, then nothing. A
space read before the first write and a membership read after the second answer `admin`.

The rules:

- **The space row and the explicit row are read in one statement** (`spaces LEFT JOIN space_members
LEFT JOIN space_roles`): one snapshot under `READ COMMITTED`, which a transaction around several
  statements is not. `loadSpaceAccess` (`lib/space-lookup.ts`) is the single-space form; multi-row
  readers join `membershipOn` / `customRoleOn` / `MEMBERSHIP_COLUMNS` (`lib/space-role.ts`). Under a
  role preview the caller's rows are not read: the persona's overlay is fixed for the request.
- **`orgRole` is pinned at admission**, like every org-level grant the request carries:
  `requireOrgContext` reads it once and the space step reuses it, so the two halves of `permissions`
  answer one instant. A caller with no admission (the scheduler revalidating an actor at fire time)
  reads it in the same statement as the rest.
- **The row that authorized is the row the request sees.** `applySpacePermissions` sets
  `c.get("space")` to the row it judged. A reader of other users' roles
  (`GET /api/spaces/:id/members`) re-reads the space with their rows, in one statement.
- **A write whose authority depends on the access columns is conditioned on them.**
  `PATCH /api/spaces/:id` checks the caller may grant the resulting default role against
  `c.get("space")`, and `updateSpace` writes `visibility` / `default_role` only where both still hold,
  else 409 `space_access_changed`. Membership writes (§6.4) need no such guard: they are bounded by
  what the actor may grant, and they serialize with org-role changes and org exits on the
  `org_members` row lock (`lockOrgMember`, `services/space-members.ts`).

What stays is the window of any request-scoped authorization: a request admitted as `builder` keeps
`builder` until it ends. Closing it would take re-resolving authority under a lock in every write,
which §13.8 rejects.

## 5. Data model

The source is `packages/db/src/schema/`; this is its access-control part.

```sql
-- enums.ts
org_role: owner | admin | member | guest

-- spaces (access columns)
visibility    text NOT NULL DEFAULT 'open'     CHECK (visibility IN ('open', 'closed', 'private'))
default_role  text NOT NULL DEFAULT 'operator' CHECK (default_role IN ('admin', 'builder', 'operator', 'runner', 'viewer'))
CONSTRAINT spaces_default_is_open CHECK (NOT is_default OR visibility = 'open')

-- spaces: personal spaces (§3.6)
owner_user_id text REFERENCES "user"(id) ON DELETE RESTRICT
orphaned_at   timestamptz
CONSTRAINT spaces_personal_is_private   CHECK (owner_user_id IS NULL OR visibility = 'private')
CONSTRAINT spaces_personal_not_default  CHECK (owner_user_id IS NULL OR NOT is_default)
CONSTRAINT spaces_orphaned_is_personal  CHECK (orphaned_at IS NULL OR owner_user_id IS NOT NULL)
UNIQUE INDEX uq_spaces_org_owner (org_id, owner_user_id) WHERE owner_user_id IS NOT NULL

-- custom role definitions (org-scoped)
CREATE TABLE space_roles (
  id           text PRIMARY KEY,                 -- srl_ + uuid
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key          text NOT NULL,                    -- slug, unique per org, never a preset name
  name         text NOT NULL,
  description  text,
  permissions  text[] NOT NULL,                  -- assignable space permissions, checked at write
  shows_studio boolean NOT NULL DEFAULT true,    -- display attribute, not a permission
  created_by   text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, key),
  CHECK (key NOT IN ('admin', 'builder', 'operator', 'runner', 'viewer'))
);

-- organizations: the personal-space default, a preset or a custom role (§3.6)
personal_space_preset_role text
personal_space_role_id     text
FOREIGN KEY (personal_space_role_id, id) REFERENCES space_roles(id, org_id) ON DELETE RESTRICT
CHECK (num_nonnulls(personal_space_preset_role, personal_space_role_id) <= 1)

-- explicit membership
CREATE TABLE space_members (
  space_id       text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id        text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  preset_role    text CHECK (preset_role IN ('admin', 'builder', 'operator', 'runner', 'viewer')),
  custom_role_id text REFERENCES space_roles(id) ON DELETE RESTRICT,
  added_by       text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, user_id),
  CHECK (num_nonnulls(preset_role, custom_role_id) = 1)
);

-- invitations carry the space assignments applied on accept
org_invitations.space_assignments jsonb NOT NULL DEFAULT '[]'
  -- [{ "space_id": "spc_…", "preset_role": "builder" } | { "space_id": "spc_…", "custom_role_id": "srl_…" }]

-- OIDC organization sign-up uses the same entries
oauth_clients.signup_space_assignments jsonb NOT NULL DEFAULT '[]'
```

A chat conversation belongs to its organization and author. Its origin space (`chat_sessions.space_id`,
nullable) and the spaces it touched (`chat_session_spaces`) form the set that filters it;
`chat_sessions.restricted` limits it to the origin space.

Design notes:

- **Presets are not rows**, so "preset or custom" is two nullable columns under a `num_nonnulls` check.
  Presets are enforced by CHECK, custom roles by FK.
- **`ON DELETE RESTRICT` on `custom_role_id`**: deleting an assigned role is a 409 naming the count;
  reassign first, so no access disappears silently. Pending invitations also block it; OIDC sign-up
  policies are checked again at sign-up (§7.2).
- **Invitation assignments** are checked at invite time. An `admin` invitation with a non-empty list is
  a 400 (an admin already runs every space). They name team spaces only.
- **`default_role` is a preset only**: a custom default for open spaces would need a second column and
  a third check.
- **Deletes**: space delete removes `space_members` through the FK (`SPACES.md`, "Delete cascade").
  Organization delete cascades `space_roles`, and the organization's own `personal_space_role_id` goes
  with its row, so its `RESTRICT` does not block.
- `visibility` is `text` with a CHECK rather than a pg enum, as `webhooks.level`.

## 6. HTTP surface

Casing per `docs/CASING_CONVENTIONS.md`: snake_case on the wire, with the `id`/`*Id` carve-outs.

### 6.1 Org users — `/api/orgs/:orgId/members`

Guarded by `requirePermission("members", …)`; the assignable-role policy runs in the service, under the
ownership lock (§3.2).

- An invitation's `role` is `admin`, `member` or `guest`. A role change
  (`PUT …/members/:userId`, `changeMemberRole`) also accepts `owner`, from an owner on a dashboard
  session only.
- `POST /api/orgs/:orgId/leave` answers **409 `last_owner`** to the last owner. `changeMemberRole` and
  `removeMember` never do (§3.2).
- The invitation body carries `space_assignments`, grants in **team** spaces. Admins require an empty
  list; other roles may carry grants or none (a guest with none is the sharing invitation of §6.10:
  their personal space is the grant). Every space and custom role must belong to the organization.
- Acceptance takes the role and assignments returned by the atomic token claim, so an edit committed
  before the claim takes effect. Grants are applied in the membership transaction; deleted targets are
  skipped and logged.
- One invitation is pending per (organization, email) (`uq_org_invitations_pending`). A second create
  for a valid pending address is **409 `invitation_already_pending`** with its `invitation_id`: the
  first link and its assignments stay. An expired row is cancelled so a new one can follow.

### 6.2 Roles — `/api/roles` (org-scoped)

| Method   | Path                    | Permission     | Notes                                                                         |
| -------- | ----------------------- | -------------- | ----------------------------------------------------------------------------- |
| `GET`    | `/api/roles`            | `roles:read`   | presets (`kind: "preset"`, read-only, with their permissions) and custom rows |
| `POST`   | `/api/roles`            | `roles:write`  | `{ key, name, description?, permissions[] }` → 201                            |
| `PATCH`  | `/api/roles/:id`        | `roles:write`  | name, description, permissions                                                |
| `DELETE` | `/api/roles/:id`        | `roles:delete` | 409 `role_in_use` while held                                                  |
| `GET`    | `/api/roles/vocabulary` | `roles:read`   | the strings a custom role may hold, grouped by resource                       |

- The 409 carries `member_count`, `pending_invitation_count`, `signup_assignment_count` and
  `org_default`.
- A vocabulary entry is `{ permission, action, api_key_grantable, requires_one_of }`.
  `requires_one_of` lists the reads a role holding the permission must hold one of, canonical first
  (empty when none, §3.3). There is no `level` field, since every entry is space-level.
- Object discriminator `object: "role"`; audit `role.created` / `role.updated` / `role.deleted`.

### 6.3 Spaces — `/api/spaces`

`GET /api/spaces` filters by caller:

| Caller        | Sees                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------- |
| owner / admin | all team spaces                                                                                               |
| member        | `open` (implicit), `closed` (listed, `access: "none"`, cannot enter), `private` **only** with an explicit row |
| guest         | explicit rows only                                                                                            |
| API key       | its own space only, never a personal space                                                                    |

A caller's own personal space is in every listing, nobody else's, except an orphaned one, listed to
owners and admins with `access: "none"` so they can convert or sweep it (§3.6). Each item carries
`personal`; the owner/admin projection adds `orphaned_at`. The owner is deliberately not named on the
wire.

Each item also carries `visibility`, `default_role`, `access: "member" | "none"`, `role` (a role
reference with its display name, or `null`) and `permissions`, the caller's effective set there with
the ceiling applied. The SPA reads nothing else to decide what to render (§8).

`PATCH /api/spaces/:id` takes `space-settings:write` and accepts `visibility` and `default_role`:

- anything but `open` on the default space is a 400 (the DB check backs it);
- changing a default preset, or opening a space with it, must not grant more than the actor's own
  effective set there;
- the write is conditioned on the values that check read (§4.4): a concurrent change makes it
  409 `space_access_changed`.

`POST /api/spaces` takes `spaces:write`. The creator gets no membership row: they are an admin already,
or could not create.

### 6.4 Space members — `/api/spaces/:id/members`

| Method   | Path                              | Permission                  | Notes                                                                                               |
| -------- | --------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/spaces/:id/members`         | `space-members:read`        | explicit rows; implicit ones need `members:read` too                                                |
| `POST`   | `/api/spaces/:id/members`         | `space-members:invite`      | one of `userId` or `email`, plus one role reference                                                 |
| `PATCH`  | `/api/spaces/:id/members/:userId` | `space-members:change-role` |                                                                                                     |
| `DELETE` | `/api/spaces/:id/members/:userId` | `space-members:remove`      | the response says `access_after: "implicit" \| "none"` (a `member` in an open space stays implicit) |

Audit: `space.member_added` / `space.member_role_changed` / `space.member_removed`.

- Implicit rows (`source: "org_role" | "open_space"`) are the organization directory seen through a
  space, so a guest holding preset `admin` manages what the space granted and enumerates nothing else.
- `POST` only creates an explicit row, for an existing organization member: 409 for an owner, admin or
  an existing row. An email is trimmed, lowercased and matched exactly inside the organization; unknown
  and outside addresses answer the same 404. Inviting a new user is a `members:invite` action.

**The subset rule** bounds both ends:

- the role handed out (self-changes included) must be within the actor's effective,
  credential-ceilinged space permissions; a removal is judged on the implicit preset it exposes;
- the **target**: `PATCH` and `DELETE` are 403 unless the actor already holds everything the target's
  current explicit role grants. Without it, removal in a `closed` space exposes no implicit role, so
  `space-members:remove` alone would eject a preset-`admin` member. Self-removal and self-changes stay
  permitted.

So an invite-only or change-role-only custom role cannot use delegation to gain permissions. Full space
admins manage every preset, restoring a member they or another lowered. Owners and admins hold `admin`
everywhere, so the bound never binds them. There is no last-admin rule.

**Deferred assignments** (an invitation's `space_assignments`, an OIDC sign-up policy's,
`services/space-assignments.ts`) are checked for organization ownership and role rules only: they are
applied later, with no actor to read a ceiling from. The guarantee holds because `members:invite` and
`members:change-role` are granted to `owner` and `admin` alone, who hold every space permission
everywhere. Granting either to `member` or `guest` would break it;
`test/unit/lib/deferred-assignment-authority.test.ts` refuses the grant.

`GET /api/spaces/:id/roles` accepts any of `space-members:invite`, `space-members:change-role` or
`space-settings:write` (`requireAnyPermission`, which audits the denial naming all three). It returns
the roles the caller may grant, by the same predicate as the writes, to guest space administrators
too. The frontend uses it for membership roles and default presets.

### 6.5 Org list — `GET /api/orgs`

Each item carries `permissions`, the org-level effective set with principal grants; `role` stays for
display. Organization detail returns `members: []` without `members:read` and `invitations: []` without
`members:invite`: `org:read` alone never exposes the directory, invitation tokens or deferred grants.

### 6.6 OpenAPI

Every route is described in `apps/api/src/openapi/paths/`, with a 403 on every guarded one
(`scripts/verify-openapi.ts` enforces it). A contract change regenerates the baseline
(`bun run openapi:baseline`), which `detect:breaking` compares against.

### 6.7 Role preview — `X-View-As`

An owner or administrator can have any authenticated request answered as a lesser **persona**: an org
role (`member` or `guest`), optionally with a preset or custom role in one space. It shows what a role
reaches before assigning it. It only restricts: nothing is minted, `user` and `orgRole` stay real, and
it is applied where `permissions` is written (§4.2).

The vocabulary is shared by every end (`@appstrate/core/permissions`):

| Constant                | Value              | Carries                                                                                     |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------------------- |
| `VIEW_AS_HEADER`        | `X-View-As`        | `org_role=member; space=spc_…; role=preset:viewer`, sent by `buildScopingHeaders()`         |
| `VIEW_AS_QUERY`         | `view_as`          | the same grammar on `/api/realtime/*`, where `EventSource` sends no header (header refused) |
| `VIEW_AS_ACTIVE_HEADER` | `X-View-As-Active` | response marker `1`, on every response produced under a validated persona                   |

`space` and `role` go together; `role` is `preset:<preset>` or `custom:<srl_ id>`. The
platform's in-process bearer (§7.4) carries the persona, read again at each call, so a tool call made
under a preview reaches what the previewed role reaches.

Only cookie sessions and the CLI/instance token may carry one, and only for a real `owner` or `admin`.
A refusal refuses the **request**, never falls back to real permissions. `VIEW_AS_REFUSAL_CODES`:

| Code                  | Status | When                                                                                    |
| --------------------- | ------ | --------------------------------------------------------------------------------------- |
| `invalid_view_as`     | 400    | the value does not parse (grammar, unknown key, `space` without `role`)                 |
| `view_as_unsupported` | 400    | the credential cannot carry a persona: API keys, OIDC dashboard or end-user tokens, MCP |
| `view_as_forbidden`   | 403    | real role not owner or admin, or role not grantable by the caller in that space         |
| `view_as_not_found`   | 404    | the space, custom role or organization named is not the caller's                        |

`GET /api/orgs` and `GET /api/me/orgs` skip `requireOrgContext`, so a persona there needs `X-Org-Id`
to say which organization it applies to (without it, `400 invalid_view_as`; a non-member org is 404).
The other rows of those listings keep the real role.

- **Client rule: on any of the four codes, drop the persona.** Do not retry without the header. A plain
  `404 not_found` under an active persona is the previewed role's own wall, and the preview stays.
- A persona carries no per-principal module grant (billing managers, say): that belongs to the person.
- **Writes are allowed**, so "can this role run an agent" is testable; the audit row records
  `after.viewAs` beside the real `actor_id`. A run launched under a preview executes with the real
  actor and the run's server-minted credentials: the run plane carries no persona.

**Restriction only, never mint.** Minting a token for the previewed profile is how a "view as" feature
leaks accounts, and a preview the server does not enforce is worse than none. For the same reason:

- eligibility stops at org owner and admin, so "never elevate" is trivially true. A space admin
  previewing a lower role would need a changed eligibility check and a space-half intersection (§4.2);
- previewing a specific user is not supported: it needs its own policy (consent, notice, no writes);
- previewing a credential is not offered: an API key's reach is readable from its scopes.

### 6.8 Package catalogs and shared mutations

Two questions, two views:

| View        | Answers                                      | Lists                            |
| ----------- | -------------------------------------------- | -------------------------------- |
| **Index**   | what can I launch here? (usage)              | the **active** set only          |
| **Library** | what is placed here, in what state? (manage) | every placement, one switch each |

A package's draft, versions and identity are shared by every space it is placed in, and
`packages.home_space_id` alone says who may change them (§6.9). A package id the caller cannot see is
404; one they see but do not govern is 403. Bulk requests authorize every target before changing any.

`GET /api/spaces/:id/packages` filters the space's placement rows by the caller's per-type read
permissions, ceiling applied. `GET /api/spaces/:id/packages/:scope/:name` needs `spaces:read` **and**
the row's type `:read`, so the detail never answers for a type the listing hides.

#### The library: the map of placements

Both library shapes project two axes: the **home** that governs a package, and the `space_packages`
rows that place it elsewhere and say whether each space runs it. Every row is a package, and each entry
of its `placements` is one space it is placed in that the caller reads for that type:

- `via`, why it is there. For a built-in package: `system`, or `organization` when a reach alone
  activates it (no row, or an offer row). Otherwise: `home`, `shared` (a placement row outside the
  home) or `organization` (the package reaches the space, which holds no placement row, §6.10).
- `state`, whether the space runs it, from the one activation rule (§6.10): `active` (a row `enabled`,
  or no row and a deployment default or a reach), `inactive` (a row `false`: switched off, or placed by
  someone who could not switch it on there), `none` (nothing switches it on). The row always wins,
  system packages included. A `shared` entry has a row, so it is `active` or `inactive`.
- `shared_by`, who placed it, on `shared` entries only. `null` when a home move left the row (§6.9),
  when the account is gone, or once its owner left the organization: the name is read through the
  organization's memberships.

A placement nobody switched on is an `inactive` entry like any other: there is no separate "shared"
section, and a placement waiting for its recipient reads like one switched off. `via` is stated once,
by `placementVia` (`services/package-activation.ts`). A row an offer no longer explains reads `shared`.

The integration detail `GET /api/integrations/{packageId}` serves the same projection for one package
and one space as `availability` (`via`, `state`, `shared_by`, `access`, `allowed_actions`,
`active_by_default`), from the shared library projection (`packageAvailabilityIn`), under
`integrations:read` on GET and `integrations:configure` on PATCH. `GET /api/me/context` (MCP `get_me`)
carries the same `via` per integration, `null` for one the caller holds a connection of that the space
does not place.

**Personal spaces.** A deployment integration is listed there with the state the deployment,
organization and space give it, and a derived reach that alone makes it active reads
`via: "organization"` (§6.10). A real row is never hidden: it is its owner's decision, so it renders
with its `state` and the switch that undoes it.

#### The library endpoints

`GET /api/library` is the organization-wide map. Any member's own credential may open it; API keys get 403.

- It returns the spaces whose own library the caller reads (where they hold `spaces:read`).
- A package needs the type's read in at least one of them where it is placed; placements in unread
  spaces are omitted. System packages show with that read.
- A package with no readable placement is listed with empty placements when its home grants
  `<type>:share` and a team space could receive it.
- The page's gate says only who may open it: each row is still governed by its own home (§6.9).
- It is actionable: an administrator moves a home, withdraws a placement, or places a package in a new
  space with `POST /api/spaces/{id}/packages` (`<type>:share` in the home, §6.10).

`GET /api/spaces/:id/library` is the same projection for **one** space, widened only to what the caller
could put there, so it never proposes a package activation would refuse:

- **team** space: what is placed, plus what the caller may place (packages whose home they hold
  `<type>:share` in, shown with `choose_spaces` in `allowed_actions`, and system packages);
- **personal** space: only what is placed (system packages included). Nothing is proposed for placing
  there (§3.6).

The types also need read in that space. The route enforces personal-space privacy and API-key
pinning. Organization administration is never required.

#### Index pages list the active set

`GET /api/agents`, `GET /api/packages/{agents|skills|integrations}`, and the dashboard, navigation and
pickers built on them list what is **active** here, from the same `activeHereSql()` the run gate reads
(§6.10). So an index has no inactive row and no "switched off" badge, and its empty state points to the
library. A package can be in the library and not the index, never the reverse.

A package the index does not list stays reachable: its detail answers 200, its home's writers can edit
it, and the detail shows that it is switched off here beside the activation action.

Activating or importing an existing package also needs readable source access and the target space's
activation permission.

#### One read rule for every content door

A **content door** hands over what a package holds. The doors are:

- the type detail (`GET /api/packages/{agents|skills|integrations}/{scope}/{name}`), version list,
  version info and version detail;
- the file explorer (`…/files`, `…/files/content`) and archive download (`…/{version}/download`, the
  `draft` one included);
- the source of a fork;
- the organization-level package settings (`/api/org-packages/{scope}/{name}/settings`) and the agent
  and integration an organization pin or default names (`/api/org-integrations`);
- the MCP `describe` of a skill and `read` of a `skill://` URI.

Each mounts `requirePackageContentRead` (or `requireForkSourceRead`, `middleware/guards.ts`), except
the skill reader and `/api/org-integrations`, which call the function. All ask one question of one
function, `assertPackageContentRead` (`lib/package-access.ts`): does the caller hold `<type>:read` in a
space where the package is **placed**, over `packageAccessSpaces` (persona and ceiling applied)? Placed
means its home, an own row that is not an offer row, or a reach (§6.10); a system package, wherever
that read is held.

- **The request's space (`X-Space-Id`) never authorizes the read.** It decides where a fork lands and
  what is displayed: the detail's per-space fields (`active`, last and running runs, stored input
  values, `availability`).
  Stored values are not served where the agent is not placed, and locked ones need `agents:read` there.
  `availability` is `null` where not placed and absent without the type's read there.
- A caller who reads it nowhere gets the opaque 404 of an absent id.
- A 403 comes only from the credential's ceiling (`requireCeiling` / `requireAnyCeiling`, §7.1). Where
  the path names the type, its read must be in the scopes (`agents:read` and `agents:run` for an
  agent's detail). Where it does not (files, download, fork), a ceiling with no package read is 403,
  and one lacking only this type is 404, so the type is not confirmed.
- `agents:run`, which lets a `runner` know an agent exists (§3.4), reads no content: the agent detail
  opens at sight level (`assertCatalogPackageAccess`) and returns everything only with `agents:read` in
  a placed space, the §3.4 summary otherwise.
- A credential bound to one space keeps its pin. One bound to a set (a message's bearer) reads
  only from the space the request entered (§7.3). A `skill://` read enters the space its URI names when
  the set holds it (`callerReachableSpaces`, `lib/reachable-spaces.ts`), and serves a skill only where
  it is placed.

Both gates carry the marker `isPackageContentRead`, so a conformance test reads the content doors off
the route table. The file routes answer `Vary: X-Org-Id` alone and revalidate `private, no-cache`.

**Not content doors:**

- the execution doors (§6.9);
- the doors of a placement in the request's space: an agent's `model`, `run-size`, `input-settings`,
  `persistence`, `runs`, `schedules` and `connection-readiness`, the library, served skills,
  `GET /api/spaces/{id}/packages/{scope}/{name}` and its `run-config`, activation, and
  `GET /api/integrations/{packageId}` (the space's view of an integration);
- `GET …/home`, which answers at sight level: where a package is, not what it holds.

Exports check readable source access, REST and MCP bundle routes alike. A caller-authored inline
manifest needs read access to every existing dependency it names before readiness shows metadata or a
run consumes content.

### 6.9 Package write authority — the home space

`packages.home_space_id` names the **one** space whose `<type>:write` (or `:delete`) authorizes
editing, publishing, restoring, renaming and deleting a package. Every other space it is placed in
**consumes** it: a placement grants use and per-space configuration, never a say over the draft.

#### Every organization package has a home

The CHECK `packages_org_package_has_home` (`org_id IS NULL OR ephemeral OR home_space_id IS NOT NULL`)
governs every write. Only two rows have no home:

- a **system** package (`org_id IS NULL`): a delivery, readable everywhere, governed by nobody;
- an inline run's **shadow row** (`ephemeral`, `insertShadowPackage`): no package route reaches it, and
  a home would make its space undeletable.

The home is set at creation from the space the creation ran in: package routes, ZIP / bundle / GitHub
import, fork (the **destination** space), the default agent, a module's post-install hook, and an
org-level MCP bearer, which acts in the space each call names
([SPACES.md](./SPACES.md#resolving-the-space-on-the-wire)). Packages belonging to no team are homed in
the **default** space, where owners, admins, builders and API keys pinned to it with `<type>:write`
edit them.

#### The write check

`assertPackageMutationAccess` (`lib/package-access.ts`) asks one question: does the caller hold the
authority in the home? `requirePackageInOrg()` is the whole authorization of a mutation route, and
those routes carry **no** `requirePermission(resource, "write")` beside it. Adding one would restore
"home **and** the space I am browsing from", costing a builder the edit of their own package from any
space where they only read. The home lookup runs through `packageAccessSpaces`, so the view-as persona
and the credential ceiling apply, and an API key stays pinned.

Refusals: another organization's package never loads (404) and a system package is a 403
(`loadGovernedPackage`). Short of the authority, a caller who cannot see the package gets a 404, so
the id is no existence oracle, and one who sees it without governing it a 403 (`refuseHomeAuthority`).

Two kinds of write differ:

- **Placement writes** (`POST /api/spaces/{id}/packages` when it places, `POST …/shares`,
  `DELETE …/shares/{spaceId}`, a bundle import's root placement) ask `placementAccessSpaces`, the
  credential's reach rather than the call's space (`assertPackageReachableForPlacement`,
  `assertPackageShareAccessForPlacement`, `assertPlacementRemovalAccess`, `heldPlacementAuthority`).
- **Writes on a placement** (activate, deactivate, configure, per-space settings) keep a current-space
  guard.

**Importing over an existing package** needs both: the import activates it in the current space, so it
needs `<type>:write` there, and it rewrites the draft, so `assertPackageMutationAccess` asks the home
(`handleImport`, `authorizeBundlePackages`).

#### Locks

The home can move between a guard and the write. Acts that change **who may see or who governs** a
package (placing it, `placePackage`; withdrawing a placement; moving the home) take the `packages` row
in their own transaction (`FOR SHARE`, `FOR UPDATE` for the move) and re-check against it, refusing
with a 403 naming the race. Placing checks authority **before** `share_target_is_home`, so a caller
who no longer governs the package cannot learn whether that space is its home. Content writes (draft,
publish, restore, delete) are checked once: they change bytes, not the graph the next check reads.

The personal-space sweeper takes the erasure's locks ([ASSISTANT.md](./ASSISTANT.md#lock-order)), then
the order of the `services/oauth-clients.ts` header: the swept space's homed packages before the
organization row, so it cannot deadlock with an activation.

#### Read follows placement

A package is read by a caller holding `<type>:read` in a space where it is **placed**: its home and
every space holding a placement (a system package is placed everywhere), whatever space the request
comes from (§6.8). `placementGrantsRead(pkg, placedIn, readable)` is the in-memory statement.

- The home half keeps an unshared draft visible to its author, and keeps write access from exceeding
  read access.
- The row half puts a shared package on the recipient's page, `enabled` or not: they must read its name
  and switch before deciding.

A row is a placement, so creating one outside the home has one door, `placePackage`, which needs
`<type>:share` in the home (§6.10). Reading A's package from B grants nothing about placing it in B.

The rule has these readers, which must agree:

| Reader              | Where                                                                           |
| ------------------- | ------------------------------------------------------------------------------- |
| catalog read        | the content doors (§6.8)                                                        |
| one-space placement | `isPackageReadableInSpace`: `requireAgent()`, the execution verdict, activation |
| library data        | each entry's `via` (§6.8); a package in none of the four gets no entry          |
| SQL                 | `placedSql(spaceId)` (`services/package-activation.ts`)                         |

`placedSql` is: `source = 'system'`, or `home_space_id` is this space, or the package reaches it
(`packageReachesSpaceSql`), or an own row here that is not `placed_by_offer`. Readers that start from
the catalog use it: the integration reads of a space, the integration type guard, declared-skill
resolution, `listSpacePackages` / `getSpacePackage` (a decision row is not a placement) and
`getResolvedRunConfig` (agents only, then `getPackageSettingsInForce`). No index reads it: an index
reads the active set. `services/package-placement.ts` holds the writes that remove a placement
(`withdrawPlacementPairs`, `withdrawPlacement`, `reconcilePlacementsAfterRehome`) and
`isPlacedElsewhere`.

#### Placed is not the same as active

Two middlewares ask two questions (`middleware/guards.ts`):

- `requireAgent()` asks **placement**. It refuses with one opaque `404 agent_not_found`, so a space
  with no placement learns nothing. Every agent route mounts it, except the persistence read, which
  mounts `requireAgentOrInlineRun()` (the same, widened to an inline run's shadow for a caller who may
  read a run of it here).
- `requireActiveAgent()` asks the **executable verdict** (`agentExecutionBlock`, `lib/package-access.ts`:
  placed and active here). Only execution doors mount it, behind `requireAgent()`, and its handler
  marker lets a conformance test read that list off the route table. Switched off is
  `404 agent_not_active_in_space`, naming the space and the call that fixes it; a placement withdrawn
  between the two reads answers `agent_not_found`.

The **execution doors** ask that verdict:

| Door                                                                | How it refuses                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `POST /api/agents/{scope}/{name}/run` (a rerun is its `rerun_from`) | `requireActiveAgent()`                                                                                        |
| `POST /api/responses`                                               | `requireActiveAgent()`                                                                                        |
| `POST …/schedules` (creation), `GET …/bundle`                       | `requireActiveAgent()`                                                                                        |
| `POST /api/runs/remote`                                             | `resolveRegistryAgent`, any package type: `package_not_active_in_space`, or the absent-id 404 when not placed |
| child run launch (`launchNamedChild`)                               | `agent_not_found` / `agent_not_active_in_space`, in the parent's space                                        |
| every schedule fire                                                 | a visible failed run; the schedule stays armed                                                                |

`POST /api/runs/remote` asks the draft authority (`403 draft_not_writable`) **after** the verdict, or
it would confirm that a package the caller may not know of exists. A not-placed package there answers
field for field like an unknown id, since the route takes the id straight from the request.

A schedule is judged at each fire because activation belongs to the space and can change after the
schedule was written (`services/scheduler.ts`). Deactivation therefore stops the cron without disabling
it, so switching back on lets the next tick run. Withdrawing a placement disables the schedules
(`package_removed`, §6.10) in the same transaction.

Everything else about a placed, switched-off agent answers normally: `GET …/model`, `/persistence`,
`/runs`, `/schedules`, the detail and the writes beside them, so the page with the switch still works.
The detail carries `active`. `GET …/connection-readiness` answers **200**, listing
`{ field: "agent", code: "agent_not_active" }` first with `blocks_run: true`.

`isPackageActiveHere` asks the activation rule through `activeHereSql()`, with the organization
boundary (`orgOrSystemFilter`) in the same query. The run gate, index filters and the hints of
`get_me` (`listActivePackageHints`) share it. A listed agent launches only when its required
integrations are active too (`inactive_required_integrations`).

#### Declared dependencies follow the declaring package

An agent's `dependencies.skills` resolve from where the **declaring** package lives (its home, or the
current space when it has none; `resolveDeclaredSkills`, `services/package-catalog.ts`). A shared
agent therefore runs with the skills beside it at home. Activation governs what a space **provides**
(hints, integration credentials, index pages, the CLI's `code sync`), not what an agent carries.

Placement still applies (`placedSql` on the anchor space). Resolving on `org_id` alone would publish a
skill no route shows, a personal-space skill included, since the write gate
(`assertPackageDependenciesAccessible`) only judges references that exist at write time. An unreachable
skill reports exactly like a missing one (`resolved: false`, `Required skill '…' is not available to
this agent`), or the message would be an existence oracle
(`test/integration/routes/declared-dependency-placement.test.ts`).

#### On the wire

A package read never carries the raw column. `AgentDetail`, `OrgPackageItem`, `OrgPackageItemDetail`
and `LibraryPackageList` report the caller's access (`homeWireForCaller`):

| Field            | Value                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `home_space_id`  | the home id **only when the caller reaches it**, else `null`                               |
| `home_writable`  | caller holds the type's `write` in the home (`holdsHomeAuthority`); always present         |
| `home_deletable` | the same for `delete` (an `operator` can delete a personal package they cannot edit, §3.6) |
| `home_shareable` | the same for `share`                                                                       |

A `null` means "no home" (system) or "not a space you can see"; `source` tells which. The raw id would
hand every reader of a personal-space package the id of a space that does not exist for them (§3.6).

The SPA gates edit and publish on `home_writable`, deletion on `home_deletable`, and the move entry on
`home_writable` of an owned package (for an integration, also `integrations:configure` in both homes).
It uses `home_space_id` to name the home and to leave it out of move destinations and client-access
rows.

#### Moving the home

`PUT /api/packages/{scope}/{name}/home` with `{ "home_space_id": … }` (required; `null` is a 400):

- the caller needs the type's `write` in the current home **and** the destination, which they must
  reach (else 404);
- a **personal** destination is **409 `home_move_into_personal_space`**, checked after the 404: a team
  package there would be out of administrators' reach. `POST …/fork` makes a private copy instead;
- an integration also needs `integrations:configure` in both homes (403, `homeMoveRefusal`): its OAuth
  clients follow the home (`moveClientsWithHome`, [SPACES.md](./SPACES.md));
- the body's `keep_in_previous_home` (default `true`) decides the placement left behind, in the same
  transaction. Other spaces keep their rows.

| `keep_in_previous_home` and the old home | Result (`withdrawPlacement`)                                                  |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| `true`, team space no offer reaches      | the row stays as an ordinary placement, listed with `shared_by: null`         |
| `true`, a space an offer reaches         | the row becomes an offer row (`placed_by_offer`; settings and schedules kept) |
| `true`, personal space no offer reaches  | withdrawn (a personal space takes only the offer outside a home)              |
| `false`                                  | row deleted with its settings; its schedules disabled `package_removed`       |

An old home holding no row is left whatever the flag says, so its schedules are disabled. The move needs
no `<type>:share`: withdrawing access is the safe direction. The audit `package.home_space_changed`
records `keptInPreviousHome` (`true`, `"offer"` or `false`) and `disabledScheduleIds`. The decision is
`reconcilePlacementsAfterRehome`; the personal-space sweeper does not call it, since its old home is
being deleted (§3.6).

**The move activates the package in its new home**, as creation does, through `activatePackageWithin`
in the same transaction. A destination that had switched it off keeps that decision, and the audit
`package.activated` (`after: { spaceId, via: "move" }`) is written only when it starts running.

#### What blocks deleting a space

- **409 `space_has_active_runs`** while any run there is `pending` or `running`, for every actor, the
  sweeper included (`countInProgressRuns`): deleting would drop runs and transcripts under a live run.
- **409 `space_homes_packages`**, naming them: moving write authority or destroying shared packages is
  never done silently. Inline shadow rows have no home, so a run never makes its space undeletable.

### 6.10 Sharing — placing a package outside its home

A package is written in one space, its **home** (§6.9). Sharing places it in another space, where its
members use it with their own credentials.

#### One row, one fact

A `space_packages` row says the package is **placed** in that space; its `enabled` column is the space's
switch.

| State            | Representation                                                           |
| ---------------- | ------------------------------------------------------------------------ |
| Not placed       | no row, unless the space is the package's home or it is a system package |
| Placed, inactive | a row with `enabled = false`                                             |
| Placed, active   | a row with `enabled = true`                                              |

- **Placed here**: `source = 'system'`, or this space is the home, or the package reaches it (an offer;
  for a personal space, the derivation below), or an own row here that is not `placed_by_offer`
  (`placedSql`, `placementGrantsRead`, §6.9).
- **Active here**: the row's `enabled` when there is one; with none, the deployment's default or a
  reach (`activeHereSql`, `isActiveHere`, below).

`enabled` has no database default, so a writer cannot switch a row on by forgetting the column.
`shared_by` (`ON DELETE SET NULL`) names who placed the package outside its home; it is NULL on a row
created at home, on the row a home move leaves behind (§6.9) and on a system package's opt-out row.

One table is enough because a package runs with the **recipient's** credentials, so switching it on is
the recipient's decision, and a placement nobody switched on must not run. A row with `enabled = false`
is already excluded by every executable reader. **Pending and off are one state**: activating, the first
time included, means "this runs with our credentials".

Vocabulary:

- **placement**: the row;
- **share**: placing a package outside its home, and everything that act owns (`…/shares`,
  `<type>:share`, `shared_by`, `via: "shared"`, the object `package_share`);
- **activate / deactivate**: the `enabled` switch;
- **withdraw**: deleting the row with its settings, the only act that takes a package out of a space;
- **offer**: the organization-wide act, through `org_package_offers`.

#### Who may do what

**Rights come from spaces, never from the placement.**

- The role in the space where a package is placed decides **use**: activate, deactivate, configure,
  run, schedule, each under the type's grant there.
- The role in its home decides **edit** (draft, publish, rename, delete, move) and **sharing**.

A placement never grants edit. Co-editing is membership of the home space, or moving the package to a
team space; the share dialog points to the home's members page.

**Share authority** is `<type>:share` in the home. `admin` and `builder` hold it; `operator`, `runner`
and `viewer` do not, and no API key ever does (`share` is absent from the key allowlist, so minting it
is refused). `assertPackageShareAccess` reads it for listing shares and
`assertPackageShareAccessForPlacement` for a placement write, with the 404/403 split of §6.9. A system
package is 403: it is readable everywhere and has no home.

**The target of a share is a team space, never a user.** A personal space takes none
(`400 validation_failed`, coded `personal_space`), and the body is `{ spaceId }`, strict. A space is
already the group primitive (a `closed` space with three members is a group), so there is no
`package_grants` table, audience enum or user group (§13.14).

**A personal space derives what it reaches.** It never receives a share, and neither an offer nor an
OAuth client has a personal axis. For member U, personal space P reaches a package or OAuth client iff:

- P is its home, or
- the deployment activates it by default, or
- a team space T where U holds `agents:run` has it: for a package, **active** in T and readable by U
  there (`agents:read`, `skills:read` or `integrations:read`); for a client, the client reaches T.

It is computed at read time, never stored, with no activation step. The read condition exists because
U's personal role reads everything placed in P: without it a `runner` of T would read from home the
prompt they cannot read in T. A client carries no content, so `agents:run` alone derives it. The owner
may switch a derived package off at home; that row is a decision (`placed_by_offer = true`), inert once
the owner leaves the team unless the platform ships the package. An orphaned personal space derives
nothing. Connections never derive.

#### Routes

| Route                                                  | Authority                                                                      | Effect            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ | ----------------- |
| `POST /api/packages/{scope}/{name}/shares`             | `<type>:share` in the home                                                     | places            |
| `GET /api/packages/{scope}/{name}/shares`              | `<type>:share` in the home                                                     | lists placements  |
| `DELETE /api/packages/{scope}/{name}/shares/{spaceId}` | `<type>:share` in the home **or** the type's `deactivate` in the target        | withdraws         |
| `POST /api/spaces/{id}/packages`                       | the type's `activate` there, plus `<type>:share` in the home if not placed yet | switches on       |
| `DELETE /api/spaces/{id}/packages/{scope}/{name}`      | the type's `deactivate` there                                                  | switches off      |
| `PUT /api/packages/{scope}/{name}/access`              | `<type>:share` in the home, plus the offer rule to change the axis             | sets the audience |

In the caller's **own** personal space, `activate` and `deactivate` are waived (§3.6).

##### Share: `POST …/shares`

- Places through `placePackage` (below). Target: a team space the offer's team axis does not cover
  (else `409 space_covered_by_axis`), not the home (`409 share_target_is_home`), with a published
  version (`409 package_has_no_version`).
- The row lands **on** when the sharer holds the type's `activate` grant in the target, else **off** for
  the recipient to switch on. Landing on is an activation, audited `package.activated`.
- Idempotent, 201 either way: an existing row keeps its state and settings. The body is the listing's
  entry for the target, `enabled` included, plus `warnings`.
- 404 for a space the caller cannot reach.
- Audits `package.access_changed` in the home and `package.space_entered` in the target, only when this
  call created the row.

##### List: `GET …/shares`

Every placement outside the home in a space the caller can name, offer rows excluded, oldest first,
with `enabled` and `shared_by`. `shared_by` is `null` once the person has left the organization, and on
the row a home move left behind.

##### Withdraw: `DELETE …/shares/{spaceId}`

- Authority is either side (`assertPlacementRemovalAccess`, re-checked against the locked home). The
  recipient side is an ordinary space grant, so an API key holding the target's `deactivate` may too.
- The row goes with its settings, and every enabled schedule of the package there, whoever owns it, is
  disabled with `package_removed`, in one transaction. **204**.
- `409 space_covered_by_axis` while the team axis covers the space.
- 404 when the space holds no row outside the home. Another member's personal space answers the same
  404, and so does a package the recipient cannot reach (`assertPackageIsReachable`).
- Audits `package.access_changed` in the home (`authority: "home" | "recipient"`,
  `disabledScheduleIds`) and `package.space_left` in the target.

##### Activate: `POST /api/spaces/{id}/packages`

One door for team and personal spaces, all three types.

- **201** when this call switched the package on, **200** with the same body when it was already on (the
  first activation of a package already on by default is a 200).
- A placed package is switched on as it stands, settings included.
- An unplaced one is placed through `placePackage`, switched on, in the same transaction, only for a
  caller with `<type>:share` in its home (404 for an id they cannot reach, 403 for one they may not hand
  out). Without it the door is update-only outside the home: no row is 404, so a withdrawal racing an
  activation makes the activation refuse rather than recreate the row. An API key never carries
  `share`, so it activates what is already placed.
- In a personal space it switches on what the space reaches (home, deployment default, derivation).
- A package the caller cannot reach at all answers that 404 here and on `PATCH` and `DELETE`
  (`assertCatalogPackageAccess` runs first).
- Audits `package.access_changed` and `package.space_entered` when it created the row, then
  `package.activated` only when the package was not already active.

##### Deactivate: `DELETE /api/spaces/{id}/packages/{scope}/{name}`

- Sets `enabled = false`, **204**, keeping the row, model, generation settings and stored input values.
  Its schedules stay armed and each fire fails visibly (§6.9).
- A package on with **no** row (system, or a default-on integration) gets one written `false`: only an
  explicit row outvotes the default.
- A package that is not on and has no row is 404, as is an id the caller cannot reach.
- Audits `package.deactivated`, only when the answer actually changed.

##### Configure: `PATCH /api/spaces/{id}/packages/{scope}/{name}`

It carries `modelId`, `generation` and `run_size` only, under `configure` (`skills:write` for a skill),
which the personal waiver does not cover. The schema is `.strict()`, so `enabled` is a 400, and the row
must hold a row here or reach the space (`requirePlacement`, 404). `gateSpacePackageWrite` takes one op per route (`activate`,
`deactivate`, `configure`), and the coarse grant check runs before the body is parsed. Only the owner
activates in a personal space: `resolveSpaceRole` answers `null` for everyone else.

#### One door places, one function removes

**`placePackage`** (`services/space-packages.ts`) is the one door creating a placement outside the
home. Its callers: the share route (`sharePackage`), the access door (`setPackageAccess`), activation
with share authority (`activatePackageWithin` with `placeAs`) and bundle import through that
activation. Against the locked `packages` row it checks, in order:

1. `<type>:share` in the locked home (403). First, so a caller who no longer governs the package cannot
   learn whether the target is its home;
2. the target is not the home (`409 share_target_is_home`), not a personal space (`400`, coded
   `personal_space`) and not covered by the team axis (`409 space_covered_by_axis`);
3. a published version exists (`409 package_has_no_version`): outside its home a package runs the latest
   published version.

Every other door that creates a row stays inside the placement rule: activation inserts only where the
package is placed without a row (home, system); deactivation materializes only the opt-out of a
default-on package; `updateSpacePackage` creates one only where placed without a row, with `enabled` =
`isActiveWithoutRow`, so configuring never activates; the integration settings route
(`PATCH /api/integrations/{id}/settings`) goes through `activatePackageWithin` without share authority.
So no organization package has a row outside its home that `placePackage` did not create. A system
package has no home, and any door may create its row.

**`withdrawPlacementPairs`** (`services/package-placement.ts`) is the one function deleting rows, over
`(package, space)` pairs. It is called by `revokePackageShare`, by `withdrawPlacement` (the reach-aware
form: where an offer still reaches the space the row becomes an offer row instead) and by an offer's
retraction. It disables every enabled schedule of the package there, locked in id order, with
`package_removed`. Re-placing does not re-arm a schedule. Only the FK cascades of a package or space
deletion remove rows otherwise.

Every door takes the lock order of the `services/oauth-clients.ts` header: `packages` `FOR SHARE` (the
offer writer `FOR UPDATE`), then `space_packages` `FOR UPDATE` (`currentPlacement`). The home move takes `packages` `FOR UPDATE`, so it
serializes against every door without blocking doors in other spaces.

#### "Active here" has one definition

**The row always wins**: its `enabled` when the space holds one, else the deployment's default or a
reach. It is written twice, in `services/package-activation.ts`: `activeHereSql(spaceId)` (correlated,
it reads the row itself) and `isActiveHere(pkg, row)` for callers holding the rows.
`package-activation-parity.test.ts` checks them over every (type, source, row, reach) case. No
placement test is needed beyond that: a row is a placement, the default without a row only switches on
packages the deployment ships (placed everywhere), and a reach places wherever it activates. Every
reader asks this: the run gate
(`isPackageActiveHere`), the caller-context hints, `AgentDetail.active`, the library's `state`, the
index pages and integration readiness. The reach half is `packageReachesSpaceSql` in SQL,
`reachesHereFor` in memory, and `reachesByAxis` (`services/space-reach.ts`) for one space row.

**The default without a row** is `source = 'system'`, except integrations: only the ones bound to the
runtime are on (`listRuntimeBoundSystemIntegrationIds`, `@appstrate/platform`, read by both twins
through `activeWithoutRowIntegrationIds()`). `SYSTEM_INTEGRATIONS` activates nothing; it offers OAuth
clients. A runtime-bound integration cannot be deactivated (`400 invalid_request`, library verdict
`runtime_bound`). Every other system package can be switched off in a space, and the platform does not
overrule that.

**A package switched off does not run**, on any door (§6.9). **Reading it is untouched**: the detail,
model, persistence, runs, schedules, readiness and the writes beside them answer normally, so the page
carrying the switch works. `AgentDetail.active` is required; index pages carry no field since they list
only the active set, and the library is how you reach a switched-off agent.

#### A placement carries no version

Outside its home a package runs the **latest published version, always**: publishing is the rollout.
A recipient cannot repair a package they do not own, so pinning would only strand them on bytes the
author stopped maintaining. A new version asking for new access is handled at launch: `409
missing_integration_connection` with its connection offers when that integration is `required`, else
the run starts without it and answers an `integration_unbound` warning with the same offer. Dependency
ranges resolve against the published catalog, and each run freezes what it resolved.

#### Reading is not executing

A package the caller may read never 404s on its detail page. With no selector,
`defaultDefinitionSelector` picks what is shown:

- the **draft** for a caller who may write the package;
- the latest **published** version for everybody else;
- the draft, read-only, when nothing is published.

`AgentDetail.definition` / `OrgPackageItemDetail.definition` (`"draft" | "published"`) say which. The
pair `draft` + `home_writable: false` renders as "never published". The readiness badge, the
input-settings editor, the file explorer (`applyDraftOverlay`) and every type's detail page use that
same function, so they never disagree.

**Launching** an omitted selector runs the published `latest`, else `404 no_published_version`, never
the draft. The CLI's `appstrate run @scope/agent` does the same; `@draft` is explicit, and `draft` and
`published` are protected tags (`isProtectedTag`).

#### The draft needs write

**Every executable or exportable form of the draft requires `<type>:write` on its package**
(`403 draft_not_writable`), from one predicate (`holdsPackageWriteAuthority`,
`assertDraftSelectorAllowed`):

- `?version=draft` on the run route, schedule writes, `connection-readiness`, the file explorer, and
  named explicitly on any detail page. So `appstrate code sync --source draft` is an author's sync;
  `--source published` (default) is everybody's. A system package's draft is 403 to everyone.
- a `dependency_overrides` value of `draft` (run route, remote run, both schedule writes), judged on
  **that dependency**. A key naming nothing the manifest declares is first a 400 (`assertDependencyOverrideKeysDeclared`), so a typo does not read as
  a missing grant.
- `stage: "draft"` on `POST /api/runs/remote`, after its execution verdict.
- `GET /api/agents/{scope}/{name}/bundle?source=draft`, so an API key needs `agents:write` to export a
  draft, as `appstrate run @scope/agent@draft --local` does.

**An export resolves what the run resolves.** `?source=draft` takes the agent's draft at the root and
every transitive dependency at the published version its range selects (integrations as a run's freeze
picks them, `resolveRunIntegrationVersions`). An unsatisfiable dependency fails with
`422 dependency_unresolved`.

**A schedule is judged when written**, and the scheduler replays that authority. On
`PATCH /api/schedules/{id}`, `version_override` and `dependency_overrides` entries are judged only when
the body carries a value **different** from the stored one, so editing the cron of a draft schedule
needs no write on the package (the actor rule of §3.3 still applies).

**The model is told the same.** The hints of `GET /api/me/context` carry `home_writable` beside
`published`; MCP `get_me` and the chat persona say a draft-only agent runs with `version=draft` only
for a caller who authors it.

#### Bundle import

Importing a bundle whose root is homed elsewhere activates the root (`bundle-import.ts`,
`activatePackage`), placing it through `placePackage` when the caller holds `<type>:share` in its home.
Otherwise the response says `root_active: false` and the refusal is logged at warn.

#### Copy control

With `org_settings.restrict_package_copy` (default `false`), the routes that hand over a whole package
in one archive need `<type>:share` in the **source's** home, else `403 package_copy_restricted`:

| Route                                   | What leaves                                       |
| --------------------------------------- | ------------------------------------------------- |
| `POST …/fork`                           | a copy, possibly into another organization        |
| `GET …/{version}/download`              | the version's archive                             |
| `GET /api/agents/{scope}/{name}/bundle` | the agent and every transitive dependency's files |

Each dependency in a bundle is checked on its own (`requireBundleDependencyReadPermissions`): the read
permission of its type (403, as for a type none covers), reachability (`404`, failing the export whole),
and the copy rule in its own home (`assertPackageCopyAllowed`). So an API key without
`integrations:read` cannot export an agent that declares an integration.

- `GET …/draft/download` is exempt: its caller already holds write over the draft and can read it whole
  in the file explorer. `/bundle?source=draft` keeps the gate, since it carries dependencies too.
- A **local** CLI run under a restricted organization therefore answers 403; a server-side run and the
  file explorer are unaffected.
- **Skills and system packages are exempt**: `code sync` downloads skills by design, and a system package
  is readable in every space with no home to ask.

Without the rule, a reader could fork a package into their personal space and share it on. The setting
is read uncached, and a cross-organization fork is judged by the source organization.

#### `home_shareable`

`homeWireForCaller` also emits `home_shareable` (§6.9). It gates the share, the listing of placements,
home-side withdrawal and an activation that places. It is not an alias of `home_writable`: a custom
role may hold either. The library exposes it per row as `allowed_actions` `choose_spaces`. Switching on
a placement that landed off, or withdrawing it from the space it landed in, needs no `share`.

#### Offers: the organization level

The audience has three levels, and the space's own row wins:

| Level            | Says                                              | Wins over              |
| ---------------- | ------------------------------------------------- | ---------------------- |
| the space's row  | `enabled = true` or `false` (a sticky opt-out)    | everything below       |
| the organization | an offer reaches the space: placed and active     | the deployment default |
| the deployment   | `source = 'system'` (integrations: runtime-bound) | nothing                |

An offer (`org_package_offers`, presence means offered) places **and** activates a package in every
team space, present and future (`all_team_spaces`), except where a space's own row says otherwise. There
is no "offered but off", no role-dependent reach and no personal axis. With the axis on, spaces are not
chosen one by one. The reach is computed per space at read time (`packageReachesSpaceSql` over
`services/space-reach.ts`), never from the caller, so the run gate and the scheduler agree.

**Offer rows.** A row a door creates outside the home while the package is placed there only by the
offer (activation, opt-out, or configuration) is a **decision**, `placed_by_offer = true`: no
`<type>:share` placed it. The library reports it `via: "organization"` and `GET …/shares` does not list
it. A real share sets the flag back to `false`, so it survives the offer's withdrawal. The flag is
decided at write time (`offerOnlyRow`): `false` in the home; else `true` in a personal space; else
`true` when an offer reaches the space and the package is not a system one.

#### The access door

`PUT /api/packages/{scope}/{name}/access` (`setPackageAccess`, `services/package-org-offers.ts`) sets
the whole audience beyond the home. The body is complete and strict:
`{ all_team_spaces, space_ids }`. Complete over what the caller can name: with the team axis off, a
stored placement in a space they cannot name is kept (`keepUnnameable`), never deleted unseen.

Validation:

- a space the organization lacks or the caller cannot name is 404;
- a personal space or the home is `400 validation_failed`, `field: "space_ids[i]"`, coded
  `personal_space` or `home_space` (`assertAccessSpaceIds`);
- `all_team_spaces: true` with a non-empty `space_ids` is 400 on `space_ids` (`lib/reach-axes.ts`);
- a published version is required to create or widen an offer;
- a system package given `space_ids` is `400 invalid_request`;
- a package active by the deployment's default takes no axis (`400 invalid_request`); narrowing or
  removing an existing offer is accepted.

In one transaction (`packages` `FOR UPDATE`) it:

1. writes the offer row, or deletes it when the axis is off;
2. makes the explicit placements outside the home equal `space_ids`: `placePackage` for each added space
   (on where the package already ran or the caller may activate, else off), `withdrawPlacement` for each
   removed one;
3. turns every explicit team row into an offer row when the axis goes on (settings and schedules kept);
4. retracts the offer from the team spaces no longer reached (`retractOffers`).

**Authority.** Every call needs `<type>:share` in the home, judged before the body is read and again
under the lock (`callerPlacementAuthority`); a system package has no home, so it needs the offer rule.
**Changing the axis** also needs the offer rule (`callerMayOffer`): an organization owner or admin on a
user credential not confined to spaces (never an API key), whose scope ceiling leaves `<type>:share`.

**Answer.** `200 { all_team_spaces, space_ids, warnings }`, idempotent: an identical body writes and
audits nothing. `space_ids` lists only spaces the caller may name. One `package.access_changed` in the
home (`before`, `after`, naming unseen spaces too, and `disabledScheduleIds`), plus
`package.space_entered` / `package.space_left` per space.

**Warnings.** An offer of an agent does **not** cascade to the integrations and skills it declares.
`warnings[]` carries one `integration_not_offered` per declared integration neither offered nor active by
default (`offerClosureWarnings`), plus activation warnings (`integration_not_active`, …) for added
spaces where the package landed on and did not run before.

`POST …/shares` and `DELETE …/shares/{spaceId}` remain for an actor who sees one space; both are
`409 space_covered_by_axis` under the team axis.

#### When the reach shrinks

Turning the axis off drops the team spaces it reached that `space_ids` does not name: **the client
states what it keeps**. Every `placed_by_offer` row outside the new reach is deleted
(`withdrawPlacementPairs`), and the package's armed schedules there are disabled (`package_removed`),
spaces holding no row included. Untouched: the home (now merely inactive if nothing else activates), a
real placement `space_ids` keeps, and everything while the deployment's default activates the package.

While the offer stands, `withdrawPlacement` turns a row into an offer row (keeping `enabled` and
settings) instead of deleting it. The personal-space sweeper counts an offer as a placement elsewhere,
so an offered package is re-homed, never deleted. Schedule creation and re-enabling lock the package and
recheck activity, and the offer writer's `FOR UPDATE` serializes it against every row writer.

#### In the library

Each row carries `access` (`{ all_team_spaces, space_ids }`, the body the access door takes) and
`allowed_actions`: `set_axis` (may change the team axis) and `choose_spaces` (may change `space_ids`).
A default-active package shows `active_by_default` and no `set_axis`, unless an offer already stands.

#### OAuth clients and connections

They follow the same shape (`lib/reach-axes.ts`, `services/space-reach.ts`): one `access`, team axis or
chosen spaces, never both. Turning the axis on deletes a client's chosen rows and a connection's shares.
A client has no item door. A connection's item doors (`PUT`/`DELETE …/shares/{spaceId}`, and the
`/api/me` twins) answer `409 space_covered_by_axis` under the axis.

| Subject      | Door                                                                   | Authority to change the organization axis                                                                                       | Why                                                                   |
| ------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Package      | `PUT /api/packages/{scope}/{name}/access`                              | `<type>:share` in the home and `callerMayOffer`                                                                                 | it places authors' work in spaces they do not govern                  |
| OAuth client | `PUT /api/integrations/{id}/oauth-clients/{clientId}/access`           | `org-integrations:configure` and `integrations:configure` in the integration's home (the former alone for a system integration) | a registration governed by its integration's home                     |
| Connection   | `PUT …/connections/{id}/access`, `PUT /api/me/connections/{id}/access` | the owner; turning it on also needs an org owner or admin with `integrations:configure` (`share_all_team_spaces`)               | it spends the owner's credential; narrowing that consent asks nothing |

The predicates are `callerMayOffer`, `accessChangeRefusal` and `connectionActions`; each takes the
subject's governance first, then the organization's right to widen.

A client of a system integration has no home, so its access must reach some space
(`400 validation_failed` on `access`, coded `reaches_no_space`).

The spaces chosen one by one are checked as a package's are (404, or `400 validation_failed` on
`space_ids[i]`; a connection has no home, and its item doors keep `400 invalid_share_target`). Each
access door records `<prefix>.access_changed` (prefixes `package`, `integration.oauth_client`,
`integration.connection`) under the home (a client's: its integration's home, the
organization for a system integration) and `<prefix>.space_entered` / `space_left` per space. Only the
platform's own withdrawals of a connection share record `integration.connection.share_removed`, with a
`reason`.

**Narrowing** a client out of a space deletes that space's default choice of it (`clearChoicesNaming`,
widening back restores none). Narrowing a client or connection out of a space disables the other
actors' enabled schedules there naming the connection (`connection_out_of_client_reach` for a client,
`connection_unshared` for a share). Where its owner loses it there too (always for a client), the
owner's are disabled as well and it leaves their pins there (`forgetConnectionsInSpaces`). An admin pin
or organization default of that space naming it refuses the narrowing (`409 connection_pinned`). A pin
or default never blocks deleting its space.

**Default OAuth client.** It is resolved at read time, never copied by a client write:

1. the organization's **enforced** default, if any: another client is `409 oauth_client_enforced`,
   whatever the door;
2. else the space's choice;
3. else the organization default reaching the space;
4. else the single client reaching it;
5. else `409 oauth_client_default_missing`.

`PUT …/default-client` with `client_ref: null` always succeeds; the list answers the result as `default`
and, for a space, `automatic` (what it resolves to with no choice). Enforcement
(`PUT /api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/enforcement`) and the reset of
spaces' choices (`POST …/default-client/reset`, plus `integrations:configure` in each named space, all
or nothing) take `org-integrations:configure` on a credential not narrowed to a space.

#### The dashboard

One dialog, « Accès » (« Gérer l'accès… »), decides owner, access and activation: an owner select
(`PUT …/home`), then « Qui y a accès » (« Tous les espaces d'équipe », or spaces chosen one by one),
with no personal-space choice.

One save sends, in this order:

1. the move, then a re-read of the library row;
2. `PUT …/access`;
3. per space, a switch-on, a switch-off or (without the home's share) a withdrawal.

A narrowing asks for confirmation with client-side counts. That order is the contract for API clients
too, published in the descriptions of `PUT …/access` and `PUT …/home`.

The team-spaces control is the one connection sharing uses (`SPACES.md`). The home reads as ownership
(« Appartient à l'organisation », « Appartient à l'équipe X », « Vous appartient »). The owner select is
enabled for a reader with `<type>:write` in the home (plus `integrations:configure` for an
integration), and absent for a system package. A client's dialog shows its integration's owner the same
way. Wire fields stay `home_*`.

---

### 6.11 A run's transcript

A run's transcript follows the run's read rule: `runs:read` for the runs the caller launched,
`runs:read-all` for the space's, and a chat message's for its author alone, who is always shown the words
they wrote. `GET /api/runs/{id}/transcript`, `GET /api/realtime/transcript?runId=`
and the MCP follow all ask `runTranscriptWithheld` (`services/state/transcript.ts`) what to leave out.
`GET /api/runs/{id}/progress` quotes `log` lines and tool names for the run and the runs below it, under
the same rule asked of each run.

Two messages carry the agent's definition:

- `system`: the platform's instructions (identity, environment, communication contract, skill and
  integration catalogs, deliverables, output format and schema);
- `user`, the first one: this run's data (input with its imposed values, files, checkpoint, pinned
  slots, memory, reported history, message), then `---`, then the agent's `prompt.md`, unless the
  conversation the run continues holds it.

| Run                                       | `system` and first `user` are served to                    |
| ----------------------------------------- | ---------------------------------------------------------- |
| registered agent                          | holders of `agents:read` in the run's space                |
| inline run                                | every reader of the run (it is their own request)          |
| system agent (`packages.source = system`) | nobody (`runs.input` and `runs.message` still follow §3.3) |
| no run row                                | nobody                                                     |

A run's tool calls are served cut at 2 KiB. One call named by `tool_call_id` is served whole only to a
reader given both messages: a call can quote the task. A reader given neither also gets no
`compaction` step, whose summary holds it.

What the record holds of other resources follows the record's rule, not those resources' doors: tool
calls and results (a `pin` call, a `recall_memory` result), and the checkpoint and pinned slots in the
first `user` message. So a reader sees the name, email and organization role a `run_context` call
returned, even without `members:read` or `end-users:read`. `persistence:read` / `persistence:delete` govern
`GET /api/agents/{scope}/{name}/persistence` (and its `/api/orgs/{orgId}` form), not the transcript:
there `persistence:delete` reads every actor's rows, else the caller reads their own and the shared
ones. `GET /api/runs/{id}` serves `runs.checkpoint` under the run read. A credential that must not see an actor's persistence must not
read that actor's runs.

## 7. Credentials other than a cookie

Every credential **declares** what it is: the required `principalKind` of the `AuthResolution` a
strategy returns (`@appstrate/core/module`). Every gate asking **who** the caller is reads it, through
`isUserPrincipal(c)` (`lib/principal.ts`).

| `principalKind` | Means                                                                                                                             | Declared by                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `user`          | the platform user by any transport: their personal spaces (§3.6), per-principal grants (§4.2), memberships in other organizations | cookie session; OIDC `oauth2-instance` (CLI device flow, MCP instance token); the bearer of a run that acts for them (§7.4) |
| `delegate`      | the user's authority under its own ceiling, never their identity                                                                  | API key (`api_key`); OIDC `oauth2-dashboard` (third-party client)                                                           |
| `end_user`      | an external identity, not a member; `endUser` is set iff this kind                                                                | OIDC `oauth2-end-user`; API key with `Appstrate-User`                                                                       |

A scope filters permission strings and cannot withhold what only **being** someone reaches, which is why
a delegate is not the user. A strategy that declares a missing or unknown kind, or `end_user`
disagreeing with `endUser`, is a 500 at its first request: never a default bucket.

The kind answers the personal-space question (`callerPersonalOwnerId`), per-principal grants
(`principalGrants`), the cross-organization fork gate (`assertForkSourceAccess`), the end-user branch of
`applySpacePermissions`, and every route refusing a non-person (profile and password, first-boot setup,
creating a space or organization, the acts of §3.6, the organization listings' bound-org filter, the
library). The `/me/connections` routes serve any kind: a `user` reaches every connection it owns across
organizations, another kind is bound to its organization (and pinned space) and capped by its ceiling.

Three other inputs answer other questions, and none is an identity signal:

| Input                      | Read where the question is                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authMethod === "api_key"` | about the key object: its space or org binding (`apiKeyOrgScopeGuard`, the pin of `packageAccessSpaces`, revocation)                                                                                                                                                                                                                                           |
| `authMethod === "session"` | the first-party cookie itself: `requirePlatformRealm`, platform-admin storage deletion, org ownership and exit gates (§3.2), a person's invitations (`listMyInvitations`, `declineMyInvitation`, behind `requireDashboardSession`, which also refuses the MCP dispatch re-entry), the chat's routes and the page of one's own assistant, behind the same guard |
| `deferOrgResolution`       | **when** the pipeline resolves org and permissions (`viewAsTransportGuard` §6.7, §4.2)                                                                                                                                                                                                                                                                         |

### 7.1 API keys

`permissions = scopes ∩ the creator's effective set in the key's space`.

- **Mint** (`validateScopes`): a non-grantable scope is a 400; one beyond the creator is filtered out.
  The creator's set is closed under the core implications, so a creator holding `credential-proxy:call`
  alone may mint a `call-own` key, and `runs:read-all` alone a `runs:read` key.
- **Request**: the pipeline pins `spaceId` from the key row; `requireSpaceContext` resolves the
  **creator's** membership there and applies `scopes`. A creator who lost the space leaves the key with
  `scopes ∩ orgPermissions`, nearly nothing: a live ceiling, with no revocation sweep. Leaving the
  **organization** revokes their keys (§3.6), or a re-invite would revive them.
- **Kind** `delegate`: a key never reaches a personal space and takes no per-principal grant.
- **Acting for an end-user** (`Appstrate-User`), it keeps only what an end-user can hold
  (`getEndUserAllowedScopes`), on the request and in the runs it launches (`apiKeyCeiling`): the list an
  `end_user` token is held to (§7.2). The implications close first, so `runs:read-all` leaves
  `runs:read` and `credential-proxy:call` leaves `call-own`. An audit row whose actor is the key
  records `after.endUserId`.

Grantability:

| Permission                                                                     | API key             | Note                                                                                                                                                     |
| ------------------------------------------------------------------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api-keys:*`                                                                   | never               | held by preset `admin`, which mints keys; a `builder` cannot                                                                                             |
| `integrations:configure`, `org-integrations:configure`, `org-agents:configure` | never               | "a key cannot do this even if its creator can" lives in the vocabulary                                                                                   |
| `connection-requests:read` / `:write`                                          | never               | a request notifies members, so it stays a person's act                                                                                                   |
| `credential-proxy:call`, `call-own`                                            | yes                 | from a creator who holds it (§3.4)                                                                                                                       |
| `runs:read-all`                                                                | yes, never end-user | a headless supervisor needs the space-wide view; an end-user holds only `END_USER_ALLOWED_SCOPES`, by token or by a key naming one                       |
| `oauth-clients:*` (oidc)                                                       | yes                 | org-level admin authority for headless client administration, unnarrowed by a space pin; the one grantable permission no OAuth client can request (§7.2) |

- `connection-requests` create and cancel also need `requireDashboardSession` and are absent from the
  MCP catalog. The recipient routes are `integrations:connect`, so any credential that can connect for a
  member reads and declines their requests: a decline notifies nobody.
- `oauth-clients:write` covers redirect URIs, secrets and the organization sign-up policy, `signupRole:
"admin"` included.
- Other organization administration refuses keys through the non-grantable `org:*`, `members:*` and
  `roles:*`.
- A key changes a package only when its pinned space is the package's **home** and its scopes grant the
  type's permission (§6.9); a system package is 403 for everyone.

#### Ownership acts are capped by the ceiling

An act authorized by **ownership** rather than a role grant never consults `permissions`, so the
ceiling is applied directly: `requireCeiling(resource, action)` passes a request with no ceiling and
otherwise needs the permission in `scopeCeiling`, refusing like `requirePermission` (403 and audit).
`requireAnyCeiling([...])` is its disjunction. `ceilingAllows` (`lib/permissions.ts`) is the one
predicate; it also caps the file ACL's creator lifecycle (`files:delete`).

It is mounted on:

- the `/api/me/connections*` routes: reads and the owner's call journal (`integrations:read`), changes
  (`integrations:connect`), deletion and handoff (`integrations:disconnect`), and
  `/api/me/integration-pins`;
- the `/api/notifications` routes and their cross-space twins (`runs:read|runs:read-all`);
- file reads (`files:read`) and `POST /api/uploads` (`agents:run`);
- package and integration routes that span spaces (`routes/packages.ts`, `org-packages.ts`,
  `org-integrations.ts`, `cross-space-reads.ts`).

The route table records these as `ceilingRequirements`, never `requirements`
(`lib/route-requirements.ts`): a session without the permission still performs the act, so the MCP
catalog filters no session on them. It does filter a delegated caller (`isGranted` asks its
`scopeCeiling`), and `describe` shows them as `ceiling_permissions`. A message's bearer carries
the user's permissions as its ceiling (§7.4), so a `viewer`, who has no
`integrations:disconnect`, removes a connection from the dashboard but not through the assistant.

#### Realtime streams

They authenticate outside the pipeline and ask for each channel what the HTTP route asks:

| Channel or stream                | Needs                                                                    |
| -------------------------------- | ------------------------------------------------------------------------ |
| `connection_update`              | the ceiling of `GET /api/me/connections` (`integrations:read`)           |
| `chat_session_update`            | `chat:read`, which no key holds                                          |
| `run_update`, `run_metric`       | `runs:read` or `runs:read-all`                                           |
| single-run and per-agent streams | a run read                                                               |
| transcript, `runId`              | the run read and `mayReadRun` on the row, else 404                       |
| transcript, `chat_session_id`    | the dashboard session cookie and the `conversationAccess` hook, else 404 |

`GET /api/realtime/runs` multiplexes the channels: it drops what the caller may not receive and is 403
only when no requested channel remains. `GET /api/orgs/{orgId}/realtime` (cookie only) carries
`run_update` and `chat_session_update` for every space, each frame judged by its space's grants
(`readableSpacesAcross`). A stream ends when an authorization change may have moved its grants, or its
credential is revoked, and the client reconnects.

### 7.2 OIDC tokens (oidc module)

| Token                                      | Kind       | Ceiling and reach                                                                                                             |
| ------------------------------------------ | ---------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `dashboard_user`                           | `delegate` | the scope claim; org slice from the subject's role, space slice from their membership in the pinned or header space           |
| `end_user`                                 | `end_user` | `END_USER_ALLOWED_SCOPES` less `llm-proxy:call`, plus `endUserGrantable` module entries; one space, own rows (`lib/actor.ts`) |
| instance (env-provisioned instance client) | `user`     | the person themselves (`resolveInstanceUser`), with `deferOrgResolution`: the org comes from `X-Org-Id`                       |

- **Requestable scopes** (`modules/oidc/auth/scopes.ts`): each permission is declared once, in the lists of
  §7.1, and each kind of client exposes the part it may delegate (`getClientScopes`). So a permission made
  grantable to API keys is at once requestable by the clients that act for a member. An `org` or
  `instance` client may register what an API key can hold, less `oauth-clients:*` (a client writing client
  registrations could widen its own) and `spaces:write` (its routes take a person's own credential only); a
  `space` client what an end-user can hold, less `llm-proxy:call` (the LLM proxy takes no end-user token).
  A client registering itself (DCR, CIMD) gets `mcp:read` and `mcp:invoke`, by name
  (`getSelfServiceScopes`). Discovery advertises the union, which is no client's list.
- **An edit to a client's scopes** decides its next authorization, with no consent screen for a first-party
  client; the rules are in `modules/oidc/README.md`.
- A third-party client is never the user: a ceiling filters permission strings, while reaching a personal
  space is a role resolution no scope names, so a client holding `agents:read` would read private drafts
  the consent screen could not refuse.
- End-users are not space members and never appear in `space_members`. Their strategy supplies no org
  role, so their fixed permissions apply in open, closed and private spaces alike, within their space.
- Ownership acts are capped by the scope claim (`requireCeiling`, §7.1). An `end_user` token reaches the
  `/api/me` connection routes only with the matching `integrations:*` scope; an instance token outside
  MCP has no ceiling; one bound to an MCP resource is capped when its scopes are partial (§7.3).

**Organization sign-up.** Organization-level OAuth clients store `signupRole` and
`signupSpaceAssignments` (camelCase like the OAuth DTO; entries snake_case). A guest policy may omit
assignments (the member gets a personal space), an admin policy requires none, a member policy may
grant. Space- and instance-level clients cannot set them. On a first sign-up, membership and all
assignments commit atomically; a deleted space or role fails the sign-up with a configuration error and
no partial membership. Existing members keep their role and memberships. The policy never syncs members
or grants future spaces.

### 7.3 MCP (mcp module)

**Token scopes bind on top of the role** (`mcpTokenCeiling`, `modules/oidc/auth/claims.ts`). A token
with both `mcp:read` and `mcp:invoke` has no ceiling: the live role decides. A token missing one gets
every permission but that one as `scopeCeiling`, on the request and its in-process dispatches, so
`mcp:read` alone reads and calls no acting tool. A POST the scopes do not cover is 403
`insufficient_scope`, with a `WWW-Authenticate` naming the scopes needed (`requireTokenScopes`,
`modules/mcp/router.ts`). Other 403s carry no challenge: a new token would not change them.

**Organization-bound bearer.** It reaches the spaces where its subject holds an MCP role (none: 403 at
admission). Discovery reports each route's space contract. An organization operation dispatches with no
space; a space operation takes its destination from the arguments, an explicit choice or the connection
context, and dispatch enforces the caller's permissions there.

**Space-bound bearer** (`aud` = `<APP_URL>/api/mcp/o/:org/s/:space`) pins its space as a space API key
does: the strategy sets the space from the audience, another `X-Space-Id` is refused, and
`pinnedSpaceScopeGuard` refuses another `/api/spaces/:id`.

The **space URL** is the only place such a bearer is accepted, and it confines whatever else reaches it
the same way, an organization bearer or a session (`confineToEndpointSpace`, `lib/auth-pipeline.ts`):
bound to that organization and space, the API-key scope allowlist (`getApiKeyAllowedScopes()`)
narrowing its ceiling. Organization-only permissions (`members:*`, `org:update`, …) are out of reach,
and neither other spaces nor other organizations are listed. On the organization URL, an
organization-bound bearer keeps the behaviour above.

**A message's bearer** allowlists the message's spaces (`credentialSpaceIds`), its origin space
alone when the conversation is limited. Each request reaches only the space it entered, so it reads a
file by id and a package's content (§6.8) from there; a `skill://` read enters the space its URI names
when the set holds it. It is a `user` principal, so personal-space access follows the caller's own. See
[space resolution and conversation history](SPACES.md#resolving-the-space-on-the-wire).

### 7.4 The platform's own bearer

A run that acts in Appstrate and a chat message, which is one, call the platform inside its own process
with a bearer that names an entry of that process's memory (`lib/run-bearer.ts`). No HTTP client can
mint or keep one: it is on no row, in no log and in no sandbox, and opens nothing once the run's tools
are closed.

- **It proves the person alone.** Their membership, role and spaces are read at each request
  (`personStanding`), under the ceiling stored on the run (`runs.platform_ceiling`): the permissions
  the conversation leaves it, its spaces, the role preview. A right lost while the run goes is lost at
  its next call, and nothing amplifies it. A conversation whose skill discovery is off holds no
  `skills:*`.
- It is always bound to one organization and to a set of spaces (`credentialSpaceIds`, §7.3): those of
  the conversation, or every space the person acts in. Without a set it would span their connections of
  every organization.
- It is no dashboard session: `requireDashboardSession` refuses it.
- It declares `principalKind: "user"`: it is the person by another transport, so personal spaces and
  per-principal grants answer as they do for them.
- Neither the credential proxy nor the LLM proxy accepts it (`lib/bearer-only.ts`). A loop reaches an
  integration only with the tools its agent holds of it, whose calls enter the credential proxy core
  inside the process, as its model calls enter the LLM proxy
  (`apps/api/src/services/llm-proxy/call.ts`).

---

## 8. SPA

Every gate is a permission check on the permission the server checks for that action:

```ts
const { can, orgRole, showsStudio } = usePermissions();
can("agents:write"); // the working space's `permissions`, or the organization's outside a space
```

There are no `isOwner` / `isAdmin` / `isMember` gates. The organization settings hide a tab the caller
holds no permission for; the space switcher lists `access: "member"` spaces (`closed` ones appear
disabled with a "request access" hint, `private` ones not at all); `RunAgentButton` renders on
`agents:run`. The role strings are display only.

### Organization administration and space sharing

- **Organization settings › Users** lists every account, guests included. Its invitation modal offers
  a standard user, an administrator or a guest (who may carry no space assignment); onboarding offers
  the first two. A pending invitation can be edited, role and spaces included.
- **Space settings › Members** shows each user's implicit or explicit access (§6.4) in an Access column
  named by its source (assigned, open space, organization role). The space `admin` preset reads "Space
  admin" everywhere, so it is never confused with an organization administrator.
  - Adding an existing user uses the member selector with `members:read`, else an exact email.
  - Inviting someone new needs `members:invite`: it creates a pending guest invitation with this space
    and role, and offers its link.
  - Pending invitations naming this space are listed under the members, with edit, copy-link and cancel.
    A second invite for a pending address is refused (`invitation_already_pending`) and points to the
    existing invitation, so a second space extends it rather than replacing its link.
  - The tab accepts `space-members:read` or `space-members:invite`; an invite-only role adds by email
    without fetching the list.
- **Organization settings › Roles** shows presets read-only and custom-role administration to holders
  of `roles:write` / `roles:delete`. The editor loads `GET /api/roles/vocabulary`, applies
  `requires_one_of` (ticking an action ticks its canonical read; a read an action depends on alone is
  locked) and the server stays the authority. Role selectors load the grantable catalog of the target
  space and never substitute a role when it fails.
- **Ownership** (§3.2): `assignableRolesForMember` offers an owner every role for another member, and
  an admin `ASSIGNABLE_ORG_ROLES` for guests and members (`packages/shared-types/src/member-role-policy.ts`;
  `canLeaveOrg` is advisory). Promoting to or demoting from owner asks confirmation.
- **Quitter l'organisation** (Organization settings › General) is shown to every member, disabled for
  the sole owner and during a preview. It states the consequences: the personal space's 30-day window,
  shared connections no longer shared, and onboarding when it was the last organization. After leaving
  or deleting an organization the SPA moves to another one, or onboarding, without a reload.
- **OIDC client forms** use the shared space-assignment picker (§7.2). Unavailable selections stay
  visible and must be repaired before saving. For administrators the Spaces section is disabled, with
  the reason; switching back restores the draft.

### Role preview

"View as" (§6.7) is offered to owners and administrators (`useCanPreviewRole()`): **Prévisualiser un
rôle** on Organization settings › Roles and on Space settings › Members. One dialog
(`components/view-as-dialog.tsx`) picks the org role, optionally a space and one of its grantable roles
(read with the real permissions). Entering with a space opens it (`viewAsEntryPath`). While previewing,
a permanent banner names the persona and carries the only exit. Elsewhere the persona is only its org
role, and the banner adds the role effective in the current space. Leaving, switching organization,
losing the session or a refusal drops it.

### The Studio

The Studio is the one gate with no API twin: `shows_studio`, a display attribute of the role, not a
permission. It is resolved per space (`spaceShowsStudio`, `lib/space-role.ts`) and carried on each
space of `GET /api/spaces` (`false` without a role; every preset shows it; owners and admins hold
`admin`; a persona resolves its previewed role).

- Every Studio route asks it beside its permission (`isStudioRoute`, `grantsRoute`,
  `apps/web/src/lib/route-access.ts`), for a space or for « Tous les espaces » (`all`).
- The Organization and Account frames do not ask it, the `open` routes (a file, a notification) keep
  their own rules, and the chat keeps the runs and files of its conversations.
- Where hidden, the products toggle drops its Studio tab, `/` opens the chat and the chat draws no link
  into the Studio. Permissions are unchanged: the chat still runs agents, and the API answers the same.

A module feature (`billing`) reaches the SPA through `useAppConfig()`: the route's `feature` in
`route-access.ts` hides the settings entry (`pages/settings/navigation.ts`) and gates the page.

---

## 9. Core / module boundary

| Surface                                                | Core             | Module                 |
| ------------------------------------------------------ | ---------------- | ---------------------- |
| org roles, `guest`                                     | yes              |                        |
| `space_members`, visibility, presets, resolver, routes | yes              |                        |
| `space_roles`, its validator, `/api/roles`             | yes              |                        |
| granting and previewing a bundle                       | yes              |                        |
| billing managers, billing contact, `billing:*`         |                  | `module-billing` (§10) |
| `principalPermissions`                                 | contract in core | any module             |

**The whole RBAC surface is OSS, with no feature flag.** `roles:write` / `roles:delete` authorize,
`canGrantSpaceRole` bounds what a grant may reach, and a deployment with no module defines, edits,
grants and previews bundles. Do not put a licence over platform routes:
`packages/module-billing/test/integration/init.test.ts` asserts the module's feature set is
`{ billing: true }`, and `apps/api/test/integration/modules/zero-footprint.test.ts` proves the role
verbs work with no module.

Core declares no billing role, column, permission, route or env var. The served OpenAPI and the SPA
types (`apps/web/src/api/schema.d.ts`) carry the billing module's contributions like any module's, and
the SPA renders them only when the server reports `features.billing`.

---

## 10. Billing (`@appstrate/module-billing`)

Two separate concepts.

**Billing managers** are organization users who act on billing without being admins.

- Table `ee_billing_managers(org_id, user_id, added_by, created_at)`, the module's own; managed at
  `PUT /api/billing/managers` (`billing:manage`).
- The module grants them `billing:read` + `billing:manage` through `principalPermissions` (§4.2).
- Role grants stay: `billing:read` for owner, admin and member (not guest), `billing:manage` for owner
  and admin.
- The row does not survive the membership: `onOrgMemberRemove` deletes it (§3.6). The `PUT` checks
  membership without a lock, so a save racing an exit can re-insert a row for the ex-member.

**Billing contact** is where invoices, receipts and alerts go: `billing_email` (NULL = fall back) and
`billing_cc` (at most 5) on `ee_billing_accounts`.

- `PATCH /api/billing/contact` (`billing:manage`) sets both, each address validated.
- It is created with the creator's email (`onOrgCreate`, `onboarding/post-signup.ts`).
- The primary address (`billing_email`, else the longest-standing owner) is the Stripe customer's
  `email`, set at checkout and updated when the contact changes, or when the owner it fell back to
  leaves.
- `sendBillingEmail` recipients: `billing_email` (else the owners' emails), plus `billing_cc`, plus
  billing managers.

---

## 11. Migration

Schema changes are drizzle migrations; row rewrites are `scripts/migration/` scripts
(`docs/NO_TRANSITIONAL_CODE.md`), whose README states the upgrade floor and the scripts above it.

---

## 12. Follow-ups

Known limitations:

- **A departed member's connections.** The org exit withdraws every share of their
  `integration_connections` (§3.6), so no other member's run binds them, and a pin or default naming one
  fails with `pinned_connection_unavailable`. The rows stay, owned by them, holding a live credential.
  Deleting or reassigning them needs its own decision.
- **Extending a pending invitation from a space form.** A second invite for a pending address is
  refused (§6.1), so the administrator edits the existing one. An atomic "add this space" would save
  that round trip; a frontend read followed by a whole-list `PUT` is not a safe merge.

---

## 13. Considered and rejected

### 13.1 Better Auth `organization` plugin (dynamic access control + teams)

It has runtime roles (`organizationRole` table, `createRole`, comma-separated roles on `member.role`)
and teams (`team`, `teamMember`). Rejected: teams carry **no per-team role or permission**
(`hasPermission` is org-level and ignores the active team), which is the one thing this model needs.
It would also replace `org_members`, `org_invitations` and the API keys for no gain. Better Auth stays
the identity provider.

### 13.2 Scope + resource selection ("`agents:read` on these three agents")

Per-resource ACL is ReBAC (Zanzibar, OpenFGA): a tuple store, a check API, list filtering in every
query and a UI to share each thing. Rejected. Because `effective(space)` is computed per request from a
resolver, a per-resource layer would be a second predicate in the same place, not a rewrite.

The cost of "space = access unit" is that hiding one agent means a new space. If that bites, the cheap
step is a `visibility: "private"` flag on a package (creator-only, filtered in SQL as `actorScopeFilter`
filters runs), not an ACL. Splitting a space does not duplicate connections: an org-scoped connection
serves every space of its organization, and its owner shares it into the new one (`SPACES.md`,
"Connections"). One created by a delegated credential (API key, third-party token) serves that
credential's space only, until its owner's session reconnects it through an org or system OAuth client;
a fields or login reconnect renews the secret and keeps the scope.

### 13.3 Presets as seeded rows per org

It would give one list for the UI and an FK for everything. Rejected: each new space permission would
need a `scripts/migration/` rewrite of N × organizations rows, where a constant reaches the right preset
in the same commit. The two-column `space_members` shape keeps database enforcement for both kinds.

### 13.4 Keeping an org-level `viewer`

Rejected: with space roles, "read everything" is `member` plus a `viewer` default on open spaces, and
"read only these" is `guest` plus `viewer` rows. A fifth org role would only save an admin one setting.

### 13.5 `billing` as an org role

The usual shape elsewhere. Rejected on the core/module boundary: the `org_role` enum is core, and a
`billing` value would put billing vocabulary there. `principalPermissions` gives `module-billing` the
same outcome and is reusable (an SSO group to permission mapping is a candidate).

### 13.6 Space-level custom roles editable by space admins

Rejected: a definer who does not hold every permission needs a ceiling check on every edit. Organization
admins hold everything, so restricting definition to them removes the problem.

### 13.7 Keeping an org-level catalogue authority (`home_space_id IS NULL`)

A package with no home would belong to "the organization's catalog", written by owners and admins: an
authority attached to no container. Instead every organization package is homed, and one belonging to
no team is homed in the **default** space, whose own `<type>:write` governs it. Rejected because:

- **Comparable products keep content in a container whose roles govern it** (shared drives, team
  spaces, projects), rather than an org-level content authority.
- **It is a second authority.** No space can express it, so every reader of write authority would ask
  two questions and every new surface would have to remember the second. One home, one predicate
  (`holdsHomeAuthority`), one reader (`assertPackageMutationAccess`).

A setting "only admins write default-space packages" is rejected for the same reason. **The lever is the
default space's role configuration.** The default space cannot be closed (`spaces_default_is_open`), so
every `member` reaches it through `default_role`, which ships as `operator` and grants no
`<type>:write`: only builders there edit these packages, unless someone sets the default to `builder` or
writes explicit memberships. The other lever is per package: `PUT …/home` moves one to a team space.

### 13.8 Locking the space row inside every membership write

`spaces FOR UPDATE` in `updateSpace` and `FOR SHARE` in every write relying on a resolved role.
Rejected: that role was resolved by `applySpacePermissions` before any transaction, so the lock
serializes against a row the authorization never read. Making it mean something needs the resolver
re-run inside every write, to shrink a window every request-scoped authorization has. §4.4 closes what
is actually wrong: torn reads, a request seeing another row than the one that admitted it, and the one
write depending on the access columns (the conditional `PATCH`).

### 13.9 Declaring each operation's permissions in the OpenAPI document

`x-permissions` per operation, or a `security` scope list. Rejected for the reason of §4.3: each
permission would be declared twice and nothing would fail when one copy moved. Publishing the derived
map into the document later is possible, from a source that cannot disagree with the routes.

### 13.10 Refusing in `invoke_operation` before dispatch

The catalog knows each requirement, so the MCP tool could refuse without calling the route. Rejected:
a second policy engine refuses things the route would allow (row-decided operations: file ACLs,
`draft_not_writable`, home authority, personal-space owner; and guards applied in the space the path
names), and moves the denial away from the one place that audits it.

So `invoke_operation` always dispatches. On a 403, **only** when the caller's own set fails the
requirement, it adds `required_permissions` (the caller-space half `describe` filters on, never
`target_space_permissions`) and says to report it and not retry. A refusal the row or target space
decided keeps the route's own error.

### 13.11 A capability endpoint for the chat access chip

An endpoint answering `{ can_run_agents, can_read_runs, … }`. Rejected: a round trip for booleans the
caller computes from the permissions it holds. The MCP server declares a tool from the route-table
grant of the operations it dispatches to (§4.3). Surfaces with no route table (chat persona, web chip)
use pure predicates of `@appstrate/core/permissions` (`canReadRuns`, `canRunAgents`,
`canComposeInline`), pinned to the route guards by a conformance test. A verdict that needs a row stays
a field of that resource (`home_writable`, §6.8).

### 13.12 Hiding denied operations from `search`

The operation index in the server instructions lists only what the caller is granted: it is always in
context, and teaching an act the token lacks buys a refusal. Search differs: the model asks on purpose,
often for the user ("can you delete X?"), and "no such operation" would be false. So `search` returns
granted matches under `operations` and the rest in that section's `denied`, ids with their
caller-space `required_permissions`. Row-decided operations stay visible for the same reason.

### 13.13 Marking row-decided operations `conditional`

A marker on each route deciding on its row, read into a `conditional` flag by `describe`. Rejected: the
flag changes nothing the model can do (a route whose row may refuse is still one to call) and each such
route would carry a hand-kept no-op middleware. The route's own error already names the reason
(`draft_not_writable`, a file ACL's 404), and §13.10 keeps it. The catalog test's allowlist names, per
unguarded route, the authority standing in for a guard.

### 13.14 Sharing a package with a person

`POST …/shares` with a user target, resolved to their personal space. Rejected: access would depend on
two paths (share and offer), so the organization could not read who has what from one place, and an
admin's activation in their own personal space would bypass the offer, since ownership waives the
activation grants (§3.6). A personal space's content is derived from its owner's team memberships
(§6.10); the owner decides at home with a row, and `enabled = false` wins over the derived reach.

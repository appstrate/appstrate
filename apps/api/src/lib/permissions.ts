// SPDX-License-Identifier: Apache-2.0

/**
 * RBAC Permission Registry — org-role matrix, space-role presets, API-key
 * allowlist.
 *
 * The resource catalog (`CoreResources`, `CoreResource`, the level table,
 * `requireCorePermission`) lives in `@appstrate/core/permissions`; this file
 * holds only the runtime policy, coupled to the auth pipeline.
 *
 * Every permission is org-level OR space-level (RBAC spec §3.4): org roles
 * grant the former ({@link orgPermissions}), space roles the latter
 * ({@link spacePermissions}, resolved per request in `lib/space-role.ts`);
 * {@link effectivePermissions} unions them under the credential ceiling, so a
 * space-level guard can never pass on a route without space context.
 *
 * ## Core vs module resources
 *
 * Every resource named below is a **core** resource (i.e. one declared on
 * `CoreResources`). Built-in modules (`webhooks`, `oidc`) and
 * external modules contribute their resources at runtime through
 * `AppstrateModule.permissionsContribution()` (paired with declaration
 * merging on `ModuleResources` for compile-time narrowing).
 * Contributions are aggregated at boot by `collectModulePermissions()`
 * and merged into:
 *   - `orgPermissions(role)` — org-level entries, by role
 *   - `presetPermissions(preset)` — space-level entries, by space-role preset
 *   - `getApiKeyAllowedScopes()` — when `apiKeyGrantable: true`
 *   - `getEndUserAllowedScopes()` — when `endUserGrantable: true`
 *
 * Removing a module from `MODULES` leaves zero footprint: no dead scope
 * strings in the role sets, no dead entries in the API-key allowlist.
 *
 * `Resource` is the **union** of both surfaces, so call sites like
 * `requirePermission("webhooks", "read")` type-check uniformly whether
 * `webhooks` ships as a module in this repo or as an external npm
 * package that opened `ModuleResources`.
 *
 * @see docs/architecture/RBAC_PERMISSIONS_SPEC.md
 * @see packages/core/src/permissions.ts (the extension surface)
 */

import type { Context } from "hono";
import type { AppEnv } from "../types/index.ts";
import type { Actor } from "./actor.ts";
import { invalidRequest } from "./errors.ts";
import { getSpaceScope } from "./scope.ts";
import {
  type ModuleResources,
  type CoreResource,
  type CoreAction,
  type CorePermission,
  type ModulePermission,
  type OrgLevelPermission,
  type OrgRole,
  type OrgRoleWithFullAccess,
  type SpaceLevelPermission,
  type SpaceRolePreset,
  ORG_LEVEL_PERMISSIONS,
  ORG_ROLES_WITH_FULL_ACCESS,
  RUNS_READ_PERMISSIONS,
  SPACE_LEVEL_PERMISSIONS,
  SPACE_ROLE_PRESETS,
  getModuleRoleScopes,
  getModulePresetScopes,
  getModuleApiKeyScopes,
  getModuleEndUserAllowedScopes,
  withImpliedPermissions,
} from "@appstrate/core/permissions";

// ---------------------------------------------------------------------------
// Resource & Action types — sourced from @appstrate/core/permissions
// ---------------------------------------------------------------------------

/** All resource names — core resources widened with module-augmented entries. */
export type Resource = CoreResource | (keyof ModuleResources & string);

/**
 * Actions available for a given resource. Delegates to `CoreAction<R>` for
 * core resources (keeping the lookup in one place); module-augmented
 * resources resolve against their own declared action union. The `& string`
 * intersection on the module branch is a type-system safety net — if a
 * module ever declares a non-string action type the inferred union
 * collapses to `never`, which propagates as a compile error at the
 * middleware call site.
 */
export type Action<R extends Resource = Resource> = R extends CoreResource
  ? CoreAction<R>
  : R extends keyof ModuleResources
    ? ModuleResources[R] & string
    : never;

/** All valid `resource:action` permission strings, derived from both core + module surfaces. */
export type Permission = CorePermission | ModulePermission;

// ---------------------------------------------------------------------------
// Org roles → org-level permissions (RBAC spec §3.2). Only ORG-LEVEL strings
// live here — the type makes a space-level string a compile error.
// ---------------------------------------------------------------------------

/** Owner: every org-level permission, derived from the catalog so a new one reaches the owner unlisted. */
const OWNER_ORG_PERMISSIONS: ReadonlySet<OrgLevelPermission> = ORG_LEVEL_PERMISSIONS;

/** Admin: everything except `org:delete` and `org:update` — the org's identity is owner-only (RBAC spec §3.4). */
const ADMIN_ORG_PERMISSIONS: ReadonlySet<OrgLevelPermission> = new Set<OrgLevelPermission>(
  [...OWNER_ORG_PERMISSIONS].filter((p) => p !== "org:delete" && p !== "org:update"),
);

/** Member: read the org, its infrastructure and its role catalog; run completions. */
const MEMBER_ORG_PERMISSIONS: ReadonlySet<OrgLevelPermission> = new Set<OrgLevelPermission>([
  "org:read",
  "members:read",
  "spaces:read",
  // A space `admin` who is only an org member must LIST assignable roles;
  // defining a bundle stays owner/admin (RBAC spec §13.6).
  "roles:read",
  "models:read",
  // Completions with the org's models (first-party chat, remote CLI); metered per call in `llm_usage`.
  "llm-proxy:call",
  // Brings its own key: spends the member's money, not the org's, and never picks the model.
  "model-provider-credentials:connect",
]);

/**
 * Guest: an org identity with no implicit reach into any space (RBAC spec
 * §3.2). Member reads minus `members:read` — no enumerating the org directory.
 */
const GUEST_ORG_PERMISSIONS: ReadonlySet<OrgLevelPermission> = new Set<OrgLevelPermission>([
  "org:read",
  "spaces:read",
  "models:read",
  // The LLM proxy is org-metered, not space-scoped, so a guest's grant lives here.
  "llm-proxy:call",
  // Same reason as for members: a guest's own key spends the guest's money, never the org's.
  "model-provider-credentials:connect",
]);

/** Org role → org-level permissions. Module org grants are layered on at resolve time. */
const ORG_ROLE_PERMISSIONS: Record<OrgRole, ReadonlySet<OrgLevelPermission>> = {
  owner: OWNER_ORG_PERMISSIONS,
  admin: ADMIN_ORG_PERMISSIONS,
  member: MEMBER_ORG_PERMISSIONS,
  guest: GUEST_ORG_PERMISSIONS,
};

// ---------------------------------------------------------------------------
// Space-role presets → space-level permissions (RBAC spec §3.3). Constants,
// not rows: a new space-level permission joins its preset in the same commit.
// ---------------------------------------------------------------------------

/** `admin`: every space-level permission, derived from the catalog. */
const ADMIN_PRESET_PERMISSIONS: ReadonlySet<SpaceLevelPermission> = SPACE_LEVEL_PERMISSIONS;

/** Families a `builder` authors and operates with, but does not govern. */
const BUILDER_EXCLUDED_PREFIXES = ["space-settings:", "space-members:", "api-keys:"] as const;

/** `builder`: author and operate — admin minus the governance surfaces. */
const BUILDER_PRESET_PERMISSIONS: ReadonlySet<SpaceLevelPermission> = new Set<SpaceLevelPermission>(
  [...ADMIN_PRESET_PERMISSIONS].filter(
    (p) => !BUILDER_EXCLUDED_PREFIXES.some((prefix) => p.startsWith(prefix)),
  ),
);

/** `operator`: use what is built — run agents, manage own connections. */
const OPERATOR_PRESET_PERMISSIONS: ReadonlySet<SpaceLevelPermission> =
  new Set<SpaceLevelPermission>([
    "agents:read",
    "agents:run",
    "skills:read",
    // `runs:read` alone — the runs this member launched. Seeing a colleague's
    // (or an end-user's) run is `runs:read-all`, which `admin` and `builder`
    // derive from the catalog and an operator does not.
    "runs:read",
    "runs:cancel",
    // Files: read only — deleting is preset admin or the creator (per-file capability check).
    "files:read",
    // Schedules: read only. Even with `schedules:write`/`schedules:delete` (builder, custom
    // roles) a caller writes schedules running as themselves; a schedule running as another
    // identity lends that identity's connections to its runs, so naming such an actor and any
    // write to such a schedule take authority over it (`mayGovernScheduleActor` in
    // routes/schedules.ts).
    "schedules:read",
    "persistence:read",
    // Browse the catalog + self-connect; activation is preset admin.
    "integrations:read",
    "integrations:connect",
    "integrations:disconnect",
    // Call the credential proxy outside a run, on own connections only. A shared connection and
    // the run path are `credential-proxy:call` (admin, builder).
    "credential-proxy:call-own",
    "end-users:read",
    "end-users:write",
  ]);

/**
 * `runner`: launch what is built and see only your own — no reading of the
 * agent's content, its skills, or anyone else's runs. `agents:run` carries the
 * summary projection of the two agent read routes (RBAC spec §3.4), which is
 * what the run form needs and nothing an author would call the agent's source.
 */
const RUNNER_PRESET_PERMISSIONS: ReadonlySet<SpaceLevelPermission> = new Set<SpaceLevelPermission>([
  "agents:run",
  // Own runs, and the ability to stop one. `runs:read-all` stays with the
  // presets that supervise a space.
  "runs:read",
  "runs:cancel",
  // Read what a run produced — the deliverable is the point of launching.
  "files:read",
  "persistence:read",
  // Browse the catalog + self-connect: a runner's own accounts are what its
  // runs authenticate with.
  "integrations:read",
  "integrations:connect",
  "integrations:disconnect",
]);

/** `viewer`: look — the `:read` actions of `operator`. */
const VIEWER_PRESET_PERMISSIONS: ReadonlySet<SpaceLevelPermission> = new Set<SpaceLevelPermission>(
  [...OPERATOR_PRESET_PERMISSIONS].filter((p) => p.endsWith(":read")),
);

/** Space-role preset → space-level permissions. Module preset grants layered on at resolve time. */
const SPACE_PRESET_PERMISSIONS: Record<SpaceRolePreset, ReadonlySet<SpaceLevelPermission>> = {
  admin: ADMIN_PRESET_PERMISSIONS,
  builder: BUILDER_PRESET_PERMISSIONS,
  operator: OPERATOR_PRESET_PERMISSIONS,
  runner: RUNNER_PRESET_PERMISSIONS,
  viewer: VIEWER_PRESET_PERMISSIONS,
};

/**
 * Core exceptions to "`R:a` needs `R:read`" ({@link readGrantsFor}); the first
 * read is the canonical one (the editor ticks it).
 */
const READ_REQUIREMENT_OVERRIDES: Partial<
  Record<SpaceLevelPermission, readonly SpaceLevelPermission[]>
> = {
  "runs:read-all": [],
  // Per-row visibility, or the route enforces the read it needs (bulk delete: `runs:read-all`).
  "runs:cancel": RUNS_READ_PERMISSIONS,
  "runs:delete": RUNS_READ_PERMISSIONS,
  // A launch is read back as a run (`canRunAgents`), not as the agent: `runner`
  // launches agents it cannot read (RBAC spec §3.4).
  "agents:run": RUNS_READ_PERMISSIONS,
  // An invite-only role adds by exact email (RBAC spec §8).
  "space-members:invite": [],
  // A launcher connects accounts from the missing-connection flow (RBAC spec §3.4).
  "integrations:connect": [],
  // No role grant gates it: a connection is removed by its owner
  // (`DELETE /api/me/connections/:id`); it caps a delegated credential there.
  "integrations:disconnect": [],
};

/**
 * Presets whose static grants are a STRICT superset of `preset`'s: the ones a
 * module contribution naming `preset` must also name, or the stronger role
 * would hold less than the weaker one for that single resource
 * (`assertPresetsUpwardClosed`).
 *
 * Computed from the matrix above, never from a position in
 * `SPACE_ROLE_PRESETS`: `runner` and `viewer` each hold something the other
 * does not, so the presets are a lattice and no tuple order can answer this.
 * Module contributions are deliberately excluded — the core matrix is what
 * defines the lattice, and this runs while those contributions are still being
 * collected.
 */
export function presetsStrictlyStrongerThan(preset: SpaceRolePreset): SpaceRolePreset[] {
  const grants = SPACE_PRESET_PERMISSIONS[preset];
  return SPACE_ROLE_PRESETS.filter((candidate) => {
    const other = SPACE_PRESET_PERMISSIONS[candidate];
    return other.size > grants.size && [...grants].every((permission) => other.has(permission));
  });
}

// ---------------------------------------------------------------------------
// API Key scopes
// ---------------------------------------------------------------------------

/**
 * Core permissions that can be granted to API keys, and requested by the OAuth
 * clients that act for a member (`modules/oidc/auth/scopes.ts` derives its
 * vocabulary from this list). Session-only operations (org management,
 * personal profiles, etc.) are excluded.
 *
 * Module-contributed API-key scopes (webhooks, oauth-clients, billing, …)
 * are merged in at runtime — callers that need the full set should use
 * {@link getApiKeyAllowedScopes} instead of reading this constant directly.
 */
export const API_KEY_ALLOWED_SCOPES: ReadonlySet<Permission> = new Set<Permission>([
  // Agents
  "agents:read",
  "agents:write",
  "agents:configure",
  "agents:delete",
  "agents:run",
  // Skills
  "skills:read",
  "skills:write",
  "skills:delete",
  // Runs. `read-all` is grantable: a headless supervisor key must be able to
  // read the whole space's runs, and the ceiling still caps it at what its
  // creator holds.
  "runs:read",
  "runs:read-all",
  "runs:cancel",
  "runs:delete",
  // Files (read the gallery / download deliverables; delete via API key
  // for headless cleanup flows)
  "files:read",
  "files:delete",
  // Schedules
  "schedules:read",
  "schedules:write",
  "schedules:delete",
  // Infrastructure
  "models:read",
  "models:write",
  "models:delete",
  // Integrations (author/edit the manifest + browse catalog + activate/connect
  // via API key for headless flows, incl. end-user OAuth via Appstrate-User
  // header)
  "integrations:read",
  "integrations:write",
  "integrations:delete",
  "integrations:install",
  "integrations:uninstall",
  "integrations:connect",
  "integrations:disconnect",
  // Spaces & End-Users
  "spaces:read",
  "spaces:write",
  "spaces:delete",
  "end-users:read",
  "end-users:write",
  "end-users:delete",
  // Credential proxy: outside a run on the connections usable in the space, and for a run
  // (`X-Run-Id`) — BYOI ("Bring Your Own Instance") for remote AFPS runs. A key minted with
  // `scopes` omitted or empty carries it when its creator holds it; a non-empty `scopes` mints a
  // narrower key.
  "credential-proxy:call",
  // Credential proxy outside a run on own connections only, under the same `scopes` rule.
  "credential-proxy:call-own",
  // LLM proxy — server-side LLM model injection for remote-backed
  // `appstrate run` and headless CI (GitHub Action). Scopes metered
  // per-call in `llm_usage` (source='proxy'). A key minted with `scopes` omitted or
  // empty carries it when its creator holds it; a non-empty `scopes` narrows the key.
  "llm-proxy:call",
]);

/**
 * The core permissions a credential acting for an END-USER can carry, whatever it is: an end-user
 * OAuth token, or an API key sending `Appstrate-User`. A subset of {@link API_KEY_ALLOWED_SCOPES}.
 *
 * An end-user is not a member: it holds what its own runs, files and connections need, plus the
 * catalogs an embedding app shows. Authoring, administration and every space-wide read stay out.
 */
export const END_USER_ALLOWED_SCOPES: ReadonlySet<Permission> = new Set<Permission>([
  "agents:read",
  "agents:run",
  "runs:read",
  "runs:cancel",
  // What a run published: narrowed per row to the end-user's own runs, like `runs:read`.
  "files:read",
  "integrations:read",
  "integrations:connect",
  "integrations:disconnect",
  "skills:read",
  "models:read",
  // Its own connections, never one a member shared: that is `credential-proxy:call`.
  "credential-proxy:call-own",
  "llm-proxy:call",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Merged view of API-key-grantable permissions (core + modules opted in). */
export function getApiKeyAllowedScopes(): ReadonlySet<string> {
  const moduleAllowed = getModuleApiKeyScopes();
  if (moduleAllowed.size === 0) return API_KEY_ALLOWED_SCOPES;
  return new Set<string>([...API_KEY_ALLOWED_SCOPES, ...moduleAllowed]);
}

/** Merged view of what a credential acting for an end-user can carry (core + modules opted in). */
export function getEndUserAllowedScopes(): ReadonlySet<string> {
  return new Set<string>([...END_USER_ALLOWED_SCOPES, ...getModuleEndUserAllowedScopes()]);
}

/**
 * Org-level permissions of `role`: static grants union module contributions at
 * `level: "org"`. The space half is resolved per request (`lib/space-role.ts`).
 */
export function orgPermissions(role: OrgRole): Set<Permission> {
  return new Set<Permission>([
    ...ORG_ROLE_PERMISSIONS[role],
    ...(getModuleRoleScopes(role) as ReadonlySet<Permission>),
  ]);
}

/** Owner or admin: the org roles that hold `admin` in every space (`ORG_ROLES_WITH_FULL_ACCESS`). */
export function hasFullAccess(role: OrgRole): role is OrgRoleWithFullAccess {
  return (ORG_ROLES_WITH_FULL_ACCESS as readonly OrgRole[]).includes(role);
}

/** Space-level permissions of a preset: static grants union module contributions naming it. */
export function presetPermissions(preset: SpaceRolePreset): Set<Permission> {
  return new Set<Permission>([
    ...SPACE_PRESET_PERMISSIONS[preset],
    ...(getModulePresetScopes(preset) as ReadonlySet<Permission>),
  ]);
}

/**
 * Every space-level string the running platform understands: the allowlist a
 * custom `space_roles.permissions` array is filtered against. A module resource
 * with `presets: []` is reachable by no role, custom ones included (fail-closed).
 */
export function knownSpaceLevelPermissions(): ReadonlySet<string> {
  const known = new Set<string>(SPACE_LEVEL_PERMISSIONS);
  for (const preset of SPACE_ROLE_PRESETS) {
    for (const perm of getModulePresetScopes(preset)) known.add(perm);
  }
  return known;
}

/**
 * The reads any one of which `permission` requires, canonical first; empty when none.
 * The module loader passes its own `known`: it runs before the module snapshot is registered.
 */
export function readGrantsFor(
  permission: string,
  known: ReadonlySet<string> = knownSpaceLevelPermissions(),
): string[] {
  if (!known.has(permission)) return [];
  const read = `${permission.slice(0, permission.indexOf(":"))}:read`;
  // Every known permission holds a `:`, so it never names an `Object.prototype` key.
  const override = READ_REQUIREMENT_OVERRIDES[permission as SpaceLevelPermission];
  const reads: readonly string[] = override ?? (permission === read ? [] : [read]);
  return reads.filter((candidate) => known.has(candidate));
}

/**
 * Held permissions that require a read ({@link readGrantsFor}) and hold none of
 * them, sorted; unknown strings ignored.
 */
export function missingReadGrants(
  permissions: Iterable<string>,
  known: ReadonlySet<string> = knownSpaceLevelPermissions(),
): { permission: string; reads: string[] }[] {
  const held = new Set(permissions);
  const missing: { permission: string; reads: string[] }[] = [];
  for (const permission of held) {
    const reads = readGrantsFor(permission, known);
    if (reads.length > 0 && !reads.some((read) => held.has(read))) {
      missing.push({ permission, reads });
    }
  }
  return missing.sort((a, b) => a.permission.localeCompare(b.permission));
}

/** A {@link missingReadGrants} entry as prose: `'agents:delete' requires 'agents:read'`. */
export function describeMissingRead({
  permission,
  reads,
}: {
  permission: string;
  reads: readonly string[];
}): string {
  const quoted = reads.map((read) => `'${read}'`).join(", ");
  return `'${permission}' requires ${reads.length === 1 ? quoted : `one of ${quoted}`}`;
}

/**
 * A stored custom bundle read against the CURRENT vocabulary: what it grants
 * here, and the entries this deployment cannot name.
 *
 * A write refuses an unknown string (`normalizePermissions`), so an entry only
 * becomes unnameable when the platform changes under the row — a module dropped
 * from `MODULES`, or a fleet whose replicas disagree on it. This is the ONE
 * place that narrowing happens: the enforcement path (`spacePermissions`) takes
 * `granted`, the wire projection (`GET /api/roles`) reports both halves. So
 * what an admin is shown is what a holder is granted, the `permissions` array a
 * listing returns is one a `PATCH` accepts back, and the difference is named
 * rather than silent.
 *
 * The stored row is left alone: a rename issued against a replica that lost a
 * module must not erase the organization's intent for the replicas that kept it.
 */
export function partitionSpacePermissions(stored: readonly string[]): {
  granted: Set<Permission>;
  unavailable: string[];
} {
  const known = knownSpaceLevelPermissions();
  const granted = new Set<Permission>();
  const unavailable: string[] = [];
  for (const permission of stored) {
    if (known.has(permission)) granted.add(permission as Permission);
    else unavailable.push(permission);
  }
  return { granted, unavailable };
}

/** One space-level permission, with the delegation facts the roles UI shows. */
export interface SpacePermissionEntry {
  permission: string;
  action: string;
  /** Can be carried by an API key (`getApiKeyAllowedScopes`). */
  api_key_grantable: boolean;
  /** Reads the role must hold one of (`readGrantsFor`), the one to add first; empty when none. */
  requires_one_of: string[];
}

/** Space-level permissions grouped under their resource, both sorted. */
export interface SpaceVocabularyGroup {
  resource: string;
  permissions: SpacePermissionEntry[];
}

/**
 * Custom-role vocabulary grouped for a picker (`GET /api/roles/vocabulary`,
 * RBAC spec §6.2). Same source as {@link knownSpaceLevelPermissions}, so what
 * the picker offers and what the validator accepts cannot drift.
 */
export function spaceLevelVocabulary(): SpaceVocabularyGroup[] {
  const apiKeyAllowed = getApiKeyAllowedScopes();
  const known = knownSpaceLevelPermissions();
  const byResource = new Map<string, SpacePermissionEntry[]>();
  for (const permission of [...known].sort()) {
    const colon = permission.indexOf(":");
    const resource = permission.slice(0, colon);
    const entries = byResource.get(resource) ?? [];
    entries.push({
      permission,
      action: permission.slice(colon + 1),
      api_key_grantable: apiKeyAllowed.has(permission),
      requires_one_of: readGrantsFor(permission, known),
    });
    byResource.set(resource, entries);
  }
  return [...byResource.entries()]
    .map(([resource, permissions]) => ({ resource, permissions }))
    .sort((a, b) => a.resource.localeCompare(b.resource));
}

/**
 * A credential's scope ceiling as the request context holds it: its scope list
 * closed under the core implications (`withImpliedPermissions`), so a key
 * scoped `runs:read-all` reaches what `runs:read` gates. Every writer of
 * `scopeCeiling` builds it here (for an API key, {@link apiKeyCeiling}), and
 * every reader (`effectivePermissions`, `ceilingAllows`, the MCP catalog)
 * takes it as it is.
 */
export function toScopeCeiling(scopes: Iterable<string>): ReadonlySet<string> {
  return withImpliedPermissions(scopes);
}

/**
 * {@link toScopeCeiling} of an API key, by the kind of actor it acts for. Acting for an end-user it
 * keeps what an end-user may hold ({@link getEndUserAllowedScopes}). The implications close first,
 * so a key naming `runs:read-all` or `credential-proxy:call` keeps the narrower permission it implies.
 */
export function apiKeyCeiling(
  scopes: Iterable<string>,
  actorType: Actor["type"],
): ReadonlySet<string> {
  const ceiling = toScopeCeiling(scopes);
  if (actorType !== "end_user") return ceiling;
  const allowed = getEndUserAllowedScopes();
  return new Set([...ceiling].filter((scope) => allowed.has(scope)));
}

/**
 * Effective permissions for one request: org-level set ∪ space-level set
 * (empty outside a space context), intersected with the credential ceiling.
 * `scopeCeiling` is the API-key scope list or the OIDC scope claim, built by
 * {@link toScopeCeiling}; a cookie session has none. The grant side is closed
 * under the same implications before the two meet: a role naming
 * `credential-proxy:call` under a key scoped `credential-proxy:call-own`
 * holds `call-own`, and a key scoped to the wider grant admits the narrower
 * one the role holds.
 */
export function effectivePermissions(input: {
  orgPermissions: ReadonlySet<string>;
  spacePermissions?: ReadonlySet<string>;
  scopeCeiling?: ReadonlySet<string>;
}): Set<Permission> {
  const { orgPermissions: org, spacePermissions, scopeCeiling } = input;
  const granted = withImpliedPermissions([...org, ...(spacePermissions ?? [])]);
  const effective = new Set<Permission>();
  for (const perm of granted) {
    if (!scopeCeiling || scopeCeiling.has(perm)) effective.add(perm as Permission);
  }
  return effective;
}

/**
 * The caller's effective permissions for this request, as a set that is always
 * there. The auth pipeline writes `c.get("permissions")` before any guard runs,
 * so a handler behind a guard always finds one; the empty fallback is
 * fail-closed cover for the typed optionality, never a branch a caller is meant
 * to take.
 *
 * It exists so that everything taking a REQUIRED permission set — the file ACL
 * (`services/files.ts`), the chat attachment resolver, the run-visibility
 * predicates — reads the context in one place instead of each call site
 * re-deriving the same fallback beside its own argument.
 */
export function callerPermissions(c: Context<AppEnv>): ReadonlySet<string> {
  return c.get("permissions") ?? new Set<string>();
}

/**
 * Whether the credential's scope ceiling leaves `permission` in reach. For an
 * act authorized by ownership rather than a role grant, which `permissions`
 * therefore cannot cap (RBAC spec §7.1). A cookie session carries no ceiling.
 */
export function ceilingAllows(c: Context<AppEnv>, permission: Permission): boolean {
  const ceiling = c.get("scopeCeiling");
  return ceiling === undefined || ceiling.has(permission);
}

/**
 * The lifecycle half of the file ACL for THIS request, passed by every file
 * resolution so a DTO's `capabilities` and the enforcement points agree.
 * Ownership is not a role grant, so `permissions` cannot cap it — the
 * credential's own scope ceiling does (RBAC spec §7.1).
 */
export function fileLifecycleCeiling(c: Context<AppEnv>): { creatorCanManage: boolean } {
  return { creatorCanManage: ceilingAllows(c, "files:delete") };
}

/**
 * The caller's effective permissions in ONE space. A list spanning spaces takes
 * one per space and decides each row by the grant of the row's space, never by
 * the request's; a single-space list is the one-grant case.
 */
export interface SpaceGrant {
  spaceId: string;
  permissions: ReadonlySet<string>;
}

/**
 * The grant the chat routes read (`/api/orgs/:orgId/chat/*`). A permission of
 * `@appstrate/module-chat`, whose `ModuleResources` augmentation this package does not compile.
 */
export const CHAT_READ_PERMISSION = "chat:read" as Permission;

/** The {@link SpaceGrant} of the space this request entered. */
export function callerSpaceGrant(c: Context<AppEnv>): SpaceGrant {
  return { spaceId: getSpaceScope(c).spaceId, permissions: callerPermissions(c) };
}

/**
 * Does this permission set read an agent's content — its prompt, its stored
 * input? `agents:read`; `agents:run` alone sees what the launch form needs.
 * Every projection of agent content, in one space or per space of a list
 * spanning several, asks this one predicate.
 */
export function readsAgentContent(permissions: ReadonlySet<string>): boolean {
  return permissions.has("agents:read");
}

/**
 * Org-level grants of `role` as an org LISTING shows them, sorted. No space
 * half: the space slice is answered per space by `GET /api/spaces`.
 */
export function listedOrgPermissions(role: OrgRole): string[] {
  return [...orgPermissions(role)].sort();
}

/**
 * Validate API key scopes against the API-key allowlist, then narrow them to
 * the creator's own authority.
 *
 * The two rules are deliberately different in kind:
 *
 *  - A scope that is not API-key-grantable — a typo, a retired spelling, or a
 *    session-only permission such as `org:delete` — is a REFUSAL (400 naming
 *    the value): dropping it would mint a key that silently lacks what was asked.
 *  - A scope the creator does not itself hold is FILTERED. "You cannot
 *    delegate more than you have" is a rule, not a mistake, and the
 *    scopes-omitted default (`validateScopes([...getApiKeyAllowedScopes()])`)
 *    depends on it.
 *
 * `creatorEffective` is the creator's effective set in the key's space — the
 * `permissions` the pipeline computed for the minting request (RBAC spec §7.1).
 *
 * @throws ApiError 400 `invalid_request` when a scope is not grantable to an
 *   API key.
 */
export function validateScopes(
  scopes: string[],
  creatorEffective: ReadonlySet<string>,
): Permission[] {
  const allowed = getApiKeyAllowedScopes();
  const ungrantable = scopes.filter((s) => !allowed.has(s));
  if (ungrantable.length > 0) {
    throw invalidRequest(
      `Unknown or non-grantable API key scope(s): ${ungrantable.join(", ")}. ` +
        `See GET /api/api-keys/available-scopes for the scopes you can grant.`,
      "scopes",
    );
  }
  return scopes.filter((s): s is Permission => creatorEffective.has(s));
}

// SPDX-License-Identifier: Apache-2.0

/**
 * "View as role" — an owner or admin previews the product as a lesser persona.
 *
 * A pure RESTRICTION of the caller's own session: nothing is minted, `c.get("user")` and
 * `c.get("orgRole")` stay real, every step is a REFUSAL. Validated in ONE org
 * ({@link validateViewAs}) whatever carrier brought it, and applied only there.
 *
 * Only the ORG set is intersected with the caller's own ({@link orgHalfFor}): `grantTo` has
 * no nesting rule, so a module may grant an org-level permission to `member` and not to
 * `owner`. The SPACE slice is a subset of the previewer's by construction — presets are
 * upward-closed (`assertPresetsUpwardClosed`), eligibility is owner/admin whose real standing
 * in every space is preset `admin`, and a custom bundle is checked grantable at validation.
 * **Widening eligibility below org admin breaks all three**: it must reintroduce a space-half
 * intersection AND read the previewer's real `space_members` row.
 *
 * @see docs/architecture/RBAC_PERMISSIONS_SPEC.md §6.7
 */

import type { Context, Next } from "hono";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { spaceRoles } from "@appstrate/db/schema";
import {
  reportPermissionDenial,
  SPACE_ROLE_PRESETS,
  VIEW_AS_ACTIVE_HEADER,
  VIEW_AS_HEADER,
  VIEW_AS_ORG_ROLES,
} from "@appstrate/core/permissions";
import type { OrgRole, SpaceRolePreset, ViewAsOrgRole } from "@appstrate/core/permissions";
import { ApiError } from "./errors.ts";
import { isSpaceId, isSpaceRoleId } from "./ids.ts";
import { SPACE_ID_RE } from "@appstrate/db/ids";
import {
  effectivePermissions,
  hasFullAccess,
  orgPermissions,
  type Permission,
} from "./permissions.ts";
import {
  resolveSpaceRole,
  spacePermissions,
  toSpaceRoleReference,
  type SpaceMemberRow,
  type SpaceRoleRef,
} from "./space-role.ts";
import { canGrantSpaceRole } from "./space-role-policy.ts";
import { auditSpaceRole } from "./space-role-assignment.ts";
import {
  loadSpaceAccess,
  validateSpaceInOrg,
  type SpaceAccessSnapshot,
  type SpaceContextRow,
} from "./space-lookup.ts";
import { isUserPrincipal } from "./principal.ts";
import type { AppEnv } from "../types/index.ts";

export interface ViewAsPersona {
  /** Org it was validated in; outside it the caller is themselves. */
  orgId: string;
  orgRole: ViewAsOrgRole;
  space: { spaceId: string; role: SpaceRoleRef } | null;
}

type PersonaRoleRequest =
  { kind: "preset"; preset: SpaceRolePreset } | { kind: "custom"; roleId: string };

interface ViewAsRequest {
  orgRole: ViewAsOrgRole;
  space: { spaceId: string; role: PersonaRoleRequest } | null;
}

/**
 * `.strict()` so a misspelled `space` is a refusal, not a whole-org preview;
 * ids are shape-checked here.
 */
const viewAsSchema = z
  .object({
    org_role: z.enum(VIEW_AS_ORG_ROLES),
    space: z.string().refine((v) => SPACE_ID_RE.test(v), {
      message: "space must be a `spc_` id followed by a canonical UUID",
    }),
    // The textual form of a space-role reference: `preset:<preset_role>` | `custom:<custom_role_id>`.
    role: z
      .string()
      .refine(
        (v) =>
          new RegExp(`^preset:(?:${SPACE_ROLE_PRESETS.join("|")})$`).test(v) ||
          (v.startsWith("custom:") && isSpaceRoleId(v.slice("custom:".length))),
        { message: `role must be preset:<${SPACE_ROLE_PRESETS.join("|")}> or custom:<srl_ id>` },
      ),
  })
  .partial({ space: true, role: true })
  .strict()
  .refine((v) => (v.space === undefined) === (v.role === undefined), {
    message: "space and role must be provided together",
  });

const personaSchema: z.ZodType<ViewAsPersona> = z.object({
  orgId: z.string(),
  orgRole: z.enum(VIEW_AS_ORG_ROLES),
  space: z
    .object({
      spaceId: z.string(),
      role: z.union([
        z.object({ kind: z.literal("preset"), preset: z.enum(SPACE_ROLE_PRESETS) }),
        z.object({
          kind: z.literal("custom"),
          role: z.object({
            id: z.string(),
            key: z.string(),
            name: z.string(),
            permissions: z.array(z.string()),
            showsStudio: z.boolean(),
          }),
        }),
      ]),
    })
    .nullable(),
});

function invalidViewAs(detail: string): ApiError {
  return new ApiError({
    status: 400,
    code: "invalid_view_as",
    title: "Invalid View-As Header",
    detail,
    param: VIEW_AS_HEADER,
  });
}

function viewAsForbidden(detail: string): ApiError {
  return new ApiError({
    status: 403,
    code: "view_as_forbidden",
    title: "View-As Forbidden",
    detail,
    param: VIEW_AS_HEADER,
  });
}

/** Its own code: "your preview died" and "not found, as the persona sees it" are both 404s here. */
function viewAsNotFound(detail: string): ApiError {
  return new ApiError({
    status: 404,
    code: "view_as_not_found",
    title: "View-As Target Not Found",
    detail,
    param: VIEW_AS_HEADER,
  });
}

/**
 * An empty segment, a missing `=` or a repeated key is `null`: "last one wins"
 * on a security header is how two readers disagree. Prototype-less throughout.
 */
function splitFields(header: string): Record<string, string> | null {
  const fields = Object.create(null) as Record<string, string>;
  for (const segment of header.split(";")) {
    const separator = segment.indexOf("=");
    if (separator === -1) return null;
    const key = segment.slice(0, separator).trim();
    const value = segment.slice(separator + 1).trim();
    if (key === "" || value === "" || key in fields) return null;
    fields[key] = value;
  }
  return fields;
}

/** `null` when absent, a throw when present and unreadable — never the same thing. */
function parseViewAs(raw: string | undefined): ViewAsRequest | null {
  if (raw === undefined) return null;
  const fields = splitFields(raw);
  const parsed = fields === null ? null : viewAsSchema.safeParse({ ...fields });
  if (!parsed?.success) {
    const reason = parsed
      ? parsed.error.issues.map((issue) => issue.message).join("; ")
      : "expected `key=value` pairs separated by `;`, each key at most once";
    throw invalidViewAs(`${VIEW_AS_HEADER} could not be parsed: ${reason}`);
  }
  const { org_role, space, role } = parsed.data;
  return {
    orgRole: org_role,
    space:
      space === undefined || role === undefined
        ? null
        : {
            spaceId: space,
            role: role.startsWith("preset:")
              ? { kind: "preset", preset: role.slice("preset:".length) as SpaceRolePreset }
              : { kind: "custom", roleId: role.slice("custom:".length) },
          },
  };
}

/** Free of Hono: `onDenial` is a parameter because SSE runs outside the pipeline. */
export async function validateViewAs(input: {
  raw: string | undefined;
  orgId: string;
  realOrgRole: OrgRole;
  onDenial: (required: string) => void;
}): Promise<ViewAsPersona | undefined> {
  const { raw, orgId, realOrgRole, onDenial } = input;
  const request = parseViewAs(raw);
  if (!request) return undefined;

  if (!hasFullAccess(realOrgRole)) {
    // Audited like any other refusal, so a member probing the header is visible.
    onDenial(`view_as:${request.orgRole}`);
    throw viewAsForbidden("Only an organization owner or administrator can preview a role.");
  }

  return {
    orgId,
    orgRole: request.orgRole,
    space: request.space
      ? await validatePersonaSpace(request.space, orgId, realOrgRole, onDenial)
      : null,
  };
}

async function validatePersonaSpace(
  requested: NonNullable<ViewAsRequest["space"]>,
  orgId: string,
  realOrgRole: OrgRole,
  onDenial: (required: string) => void,
): Promise<NonNullable<ViewAsPersona["space"]>> {
  const space = await validateSpaceInOrg(requested.spaceId, orgId);
  if (!space) throw viewAsNotFound(`Space '${requested.spaceId}' not found in this organization`);
  // A personal space has exactly one member and no role to preview: whatever
  // persona were asked for, the answer would be its owner's `admin`. Refusing
  // is also what keeps the preview a pure restriction — a previewing admin
  // holds nothing there to narrow (RBAC spec §3.6).
  //
  // Named rather than folded into the 404 above, deliberately. Collapsing it
  // would close one more oracle, but what §3.6 hides is the PROPERTY "this id
  // is a personal space", and reaching this branch means already holding the
  // id — so the enumeration has no starting point to work from. Against that,
  // the named 400 is what tells an owner why their own preview was refused.
  // §3.6 and the two tests that pin it are the contract.
  if (space.ownerUserId !== null) {
    throw invalidViewAs(
      `Space '${space.id}' is a personal space; there is no role to preview in it.`,
    );
  }
  const role = await resolvePersonaSpaceRole(orgId, requested.role);
  // Grantability against what the real caller holds THERE, the same rule that gates handing
  // the role to someone else. Owners and admins carry no `space_members` row, so `null` IS it.
  const real = effectivePermissions({
    orgPermissions: orgPermissions(realOrgRole),
    // The space is not personal (refused above): no personal-space default.
    spacePermissions: spacePermissions(resolveSpaceRole(realOrgRole, space, null, null, null)),
  });
  if (!canGrantSpaceRole(real, role)) {
    onDenial(`view_as:${requested.role.kind}`);
    throw viewAsForbidden(
      `You cannot preview a role that grants permissions you do not hold in space '${space.id}'.`,
    );
  }
  return { spaceId: space.id, role };
}

/**
 * A preset is code, so it resolves without a query; a bundle is a row, and one
 * belonging to another organization must read as absent. The refusal carries a
 * code the client reads as "drop the preview".
 */
async function resolvePersonaSpaceRole(
  orgId: string,
  ref: PersonaRoleRequest,
): Promise<SpaceRoleRef> {
  if (ref.kind === "preset") return { kind: "preset", preset: ref.preset };
  const [row] = await db
    .select()
    .from(spaceRoles)
    .where(and(eq(spaceRoles.id, ref.roleId), eq(spaceRoles.orgId, orgId)))
    .limit(1);
  if (!row) throw viewAsNotFound(`Role '${ref.roleId}' not found in this organization`);
  return {
    kind: "custom",
    role: {
      id: row.id,
      key: row.key,
      name: row.name,
      permissions: row.permissions,
      showsStudio: row.showsStudio,
    },
  };
}

/**
 * A transport question, not an identity one: will the permission middleware honour the header?
 * Only a session or a `deferOrgResolution` strategy resolves the org late enough to narrow, so the
 * predicate stays transport-shaped. The marker goes on after the handler, or via `errorHandler`.
 */
export function viewAsTransportGuard() {
  return async (c: Context<AppEnv>, next: Next) => {
    const header = c.req.header(VIEW_AS_HEADER);
    if (header !== undefined) {
      if (c.get("authMethod") !== "session" && !c.get("deferOrgResolution")) {
        throw new ApiError({
          status: 400,
          code: "view_as_unsupported",
          title: "View-As Not Supported",
          detail:
            `${VIEW_AS_HEADER} is only supported for a user session or the CLI/instance ` +
            `token, not for ${c.get("authMethod") ?? "this"} authentication.`,
          param: VIEW_AS_HEADER,
        });
      }
      parseViewAs(header);
    }
    await next();
    if (c.get("viewAs")) c.header(VIEW_AS_ACTIVE_HEADER, "1");
  };
}

/** Must run before any `permissions` write: every write site reads the persona. */
export async function resolveViewAs(
  c: Context<AppEnv>,
  orgId: string,
  realOrgRole: OrgRole,
): Promise<ViewAsPersona | undefined> {
  const resolved = c.get("viewAs");
  if (resolved) return resolved;
  const persona = await validateViewAs({
    raw: c.req.header(VIEW_AS_HEADER),
    orgId,
    realOrgRole,
    onDenial: (required) => reportPermissionDenial(c, required),
  });
  if (persona) c.set("viewAs", persona);
  return persona;
}

/**
 * The org listings skip `requireOrgContext`, so `X-Org-Id` names the previewed
 * org. Refusals rather than a silent pass: real permissions returned to a
 * client that believes it is previewing is the failure mode to avoid.
 */
export async function resolveListingViewAs(
  c: Context<AppEnv>,
  orgs: ReadonlyArray<{ id: string; role: OrgRole }>,
): Promise<void> {
  if (c.req.header(VIEW_AS_HEADER) === undefined) return;
  const orgId = c.get("orgId") ?? c.req.header("X-Org-Id");
  if (!orgId) {
    throw invalidViewAs(
      `${VIEW_AS_HEADER} names no organization on this operation. ` +
        "Send X-Org-Id alongside it to say which organization the role is previewed in.",
    );
  }
  const row = orgs.find((org) => org.id === orgId);
  if (!row) throw viewAsNotFound(`Organization '${orgId}' not found`);
  await resolveViewAs(c, orgId, row.role);
}

/**
 * ADOPTED, not resolved again: `lib/run-bearer.ts`, its only source, has just validated it
 * against what the author holds, and the credential's ceiling IS the persona's set.
 */
export function adoptViewAs(
  c: Context<AppEnv>,
  orgId: string | undefined,
  extra: Record<string, unknown> | undefined,
): void {
  const raw = extra?.viewAs;
  if (raw === undefined) return;
  const parsed = personaSchema.safeParse(raw);
  if (!parsed.success) {
    throw invalidViewAs("The credential carries a role preview this server cannot read.");
  }
  // A persona applies in ONE org. Publishing one minted for another would stamp the active
  // marker on a response no persona shaped: every accessor here is org-keyed, so it misleads.
  if (parsed.data.orgId !== orgId) return;
  c.set("viewAs", parsed.data);
}

export function personaFor(c: Context<AppEnv>, orgId: string): ViewAsPersona | undefined {
  const persona = c.get("viewAs");
  return persona?.orgId === orgId ? persona : undefined;
}

/** What a caller holding `real` at the organization keeps under `persona`: its role's grants among them. */
export function personaOrgPermissions(
  real: Set<string>,
  persona: ViewAsPersona | undefined,
): Set<string> {
  return persona ? orgPermissions(persona.orgRole).intersection(real) : real;
}

/**
 * The org half of `permissions`, for every site that writes it (one helper, so a persona
 * cannot apply on some paths and not others): the caller's role grants ∪ their principal
 * grants, replaced under a preview by the persona's role grants INTERSECTED with that
 * ({@link personaOrgPermissions}). A persona takes none of the principal grants itself, but the
 * set it is intersected with keeps them, so a preview can never exceed the caller.
 */
export function orgHalfFor(
  c: Context<AppEnv>,
  orgId: string | undefined,
  role: OrgRole,
  principal?: ReadonlySet<string>,
): { orgPermissions: Set<string>; effective: Set<string> } {
  const fromRole = orgPermissions(role);
  const real: Set<string> =
    principal && principal.size > 0 ? new Set<string>([...fromRole, ...principal]) : fromRole;
  const persona = orgId === undefined ? undefined : personaFor(c, orgId);
  const org = personaOrgPermissions(real, persona);
  return {
    orgPermissions: org,
    effective: effectivePermissions({ orgPermissions: org, scopeCeiling: c.get("scopeCeiling") }),
  };
}

/**
 * The caller's effective set IN one space, under the credential ceiling.
 * `orgHalf` defaults to the half the auth pipeline wrote; SSE passes its own.
 */
export function effectiveInSpace(
  c: Context<AppEnv>,
  ref: SpaceRoleRef | null,
  orgHalf: ReadonlySet<string> = c.get("orgPermissions") ?? new Set<string>(),
): Set<Permission> {
  return effectivePermissions({
    orgPermissions: orgHalf,
    spacePermissions: spacePermissions(ref),
    scopeCeiling: c.get("scopeCeiling"),
  });
}

export function callerOrgRole(c: Context<AppEnv>, orgId = c.get("orgId")): OrgRole {
  return personaFor(c, orgId)?.orgRole ?? c.get("orgRole");
}

/**
 * The user whose personal spaces this request may reach, or `null` when the
 * principal is not one (RBAC spec §3.6). Every `resolveSpaceRole` call site
 * passes it — no default, because a default would hand an API key its
 * creator's private drafts.
 *
 * A personal space is a member's private half, so it answers to that member's
 * own credential — `principalKind: "user"`, whatever the transport — and to
 * nothing else: a delegate (API key, OAuth dashboard client) carries the
 * creator's authority, not their privacy — its scope ceiling names permissions
 * and can never name the person's private space, which is exactly why a
 * third-party client is a delegate — and an end-user is not a member at all.
 *
 * Under a role preview it is `null`: a persona has no personal space, and
 * `X-View-As` cannot even name one ({@link validatePersonaSpace}). Answering
 * the previewer's own would put a space in the preview that the previewed role
 * does not have, which is the one thing a preview must not do.
 */
export function callerPersonalOwnerId(
  c: Context<AppEnv>,
  orgId: string | undefined = c.get("orgId"),
): string | null {
  if (!isUserPrincipal(c)) return null;
  if (orgId !== undefined && personaFor(c, orgId)) return null;
  return c.get("user")?.id ?? null;
}

/** Its own row, or none anywhere else. Exported for SSE, which has no `c.get("user")`. */
export function personaSpaceMember(persona: ViewAsPersona, spaceId: string): SpaceMemberRow | null {
  return persona.space?.spaceId === spaceId ? { ref: persona.space.role } : null;
}

/** What `resolveSpaceRole` reads about the caller in one space: the snapshot without the org role. */
export type CallerSpaceAccess = Pick<SpaceAccessSnapshot, "space" | "member"> & {
  personalDefault: SpaceAccessSnapshot["personalDefault"] | null;
};

function toCallerAccess({
  space,
  member,
  personalDefault,
}: SpaceAccessSnapshot): CallerSpaceAccess {
  return { space, member, personalDefault };
}

/**
 * `space` re-read with the caller's row as one snapshot (RBAC spec §4.4), `null`
 * if it was deleted in between. Under a preview, `space` as passed with the persona's overlay.
 */
export async function callerSpaceAccess(
  c: Context<AppEnv>,
  space: SpaceContextRow,
): Promise<CallerSpaceAccess | null> {
  const persona = personaFor(c, space.orgId);
  // A persona reaches no personal space, so it carries no personal-space default.
  if (persona) {
    return { space, member: personaSpaceMember(persona, space.id), personalDefault: null };
  }
  const snapshot = await loadSpaceAccess(space.id, space.orgId, c.get("user").id);
  return snapshot && toCallerAccess(snapshot);
}

/**
 * {@link callerSpaceAccess} from an id: one read either way. Without a preview the
 * membership join IS the space∈org lookup (`loadSpaceAccess` filters on `(id, orgId)`).
 */
export async function callerSpaceAccessById(
  c: Context<AppEnv>,
  spaceId: string,
  orgId: string,
): Promise<CallerSpaceAccess | null> {
  const persona = personaFor(c, orgId);
  if (persona) {
    const space = await validateSpaceInOrg(spaceId, orgId);
    return space && { space, member: personaSpaceMember(persona, space.id), personalDefault: null };
  }
  const snapshot = await loadSpaceAccess(spaceId, orgId, c.get("user").id);
  return snapshot && toCallerAccess(snapshot);
}

/**
 * Whether the request's credential may name `spaceId` at all: inside the space it pins and inside
 * its allowlist, each when present. `null` is a space the request would create (a personal space
 * not provisioned yet): no pin or allowlist names it, so only an unconfined credential may.
 */
export function credentialAdmitsSpace(c: Context<AppEnv>, spaceId: string | null): boolean {
  const pinned = c.get("credentialSpaceId");
  const allowed = c.get("credentialSpaceIds");
  return (
    (!pinned || pinned === spaceId) && (!allowed || (spaceId !== null && allowed.includes(spaceId)))
  );
}

/**
 * Whether the request's credential is confined to spaces: it pins one, or allowlists a set. Such a
 * credential reaches no org-level resource spanning every space that the platform scopes by
 * credential, and is bound on connections (`connectionPrincipal`). The list of what it is refused:
 * `docs/architecture/SPACES.md` → "The chat's bearer is a credential bound to a set of spaces".
 */
export function credentialConfinedToSpaces(c: Context<AppEnv>): boolean {
  return c.get("credentialSpaceId") !== undefined || c.get("credentialSpaceIds") !== undefined;
}

/**
 * The caller's effective set in ANY space of `orgId` (empty outside it, or outside what the request
 * may name), not only the request's: org role, space and membership read as one snapshot
 * (RBAC spec §4.4), under the credential ceiling.
 */
export async function callerPermissionsInSpace(
  c: Context<AppEnv>,
  spaceId: string,
  orgId: string,
): Promise<Set<Permission>> {
  if (!credentialAdmitsSpace(c, spaceId)) return new Set<Permission>();
  const snapshot = isSpaceId(spaceId)
    ? await loadSpaceAccess(spaceId, orgId, c.get("user")?.id ?? null)
    : null;
  if (!snapshot?.orgRole) return new Set<Permission>();
  const persona = personaFor(c, orgId);
  const ref = resolveSpaceRole(
    persona?.orgRole ?? snapshot.orgRole,
    snapshot.space,
    persona ? personaSpaceMember(persona, spaceId) : snapshot.member,
    callerPersonalOwnerId(c, orgId),
    snapshot.personalDefault,
  );
  return effectiveInSpace(c, ref, orgHalfFor(c, orgId, snapshot.orgRole).orgPermissions);
}

/** The persona overlay for multi-space reads (the listing, `package-access`), so a preview never reads the caller's own rows. */
export function personaMemberships(
  persona: ViewAsPersona | undefined,
): Map<string, SpaceMemberRow> | undefined {
  if (!persona) return undefined;
  const overlay = new Map<string, SpaceMemberRow>();
  if (persona.space) overlay.set(persona.space.spaceId, { ref: persona.space.role });
  return overlay;
}

/** The persona as an audit payload records it — camelCase explicit keys (CASING_CONVENTIONS 4m). */
export function viewAsAudit(persona: ViewAsPersona): Record<string, unknown> {
  return {
    orgRole: persona.orgRole,
    space: persona.space
      ? {
          spaceId: persona.space.spaceId,
          role: auditSpaceRole(toSpaceRoleReference(persona.space.role)),
        }
      : null,
  };
}

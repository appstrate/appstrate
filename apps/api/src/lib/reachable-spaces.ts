// SPDX-License-Identifier: Apache-2.0

import type { Context } from "hono";
import type { OrgRole, SpaceRolePreset, SpaceVisibility } from "@appstrate/core/permissions";
import type { AppEnv } from "../types/index.ts";
import type { ReachableSpaceGrant, ReachedSpaces } from "@appstrate/core/module";
import { listSpacesForPrincipal } from "../services/space-lookup.ts";
import type { Permission, SpaceGrant } from "./permissions.ts";
import { toSpaceRoleReference, type SpaceRoleRef } from "./space-role.ts";
import { forbidden, notFound, type ApiError } from "./errors.ts";
import { dispatchPin } from "./internal-dispatch.ts";
import {
  callerOrgRole,
  callerPersonalOwnerId,
  credentialAdmitsSpace,
  effectiveInSpace,
  personaFor,
  personaMemberships,
} from "./view-as.ts";

/** A space the caller holds a role in, with their effective set there. */
export interface ReachableSpace {
  id: string;
  name: string;
  isDefault: boolean;
  visibility: SpaceVisibility;
  defaultRole: SpaceRolePreset;
  ownerUserId: string | null;
  /**
   * Whether it is the caller's own personal space. None is under a role preview (it acts as
   * nobody) or for a principal that is not a user (a delegated key, an end-user).
   */
  personal: boolean;
  /** Whether the space lets an MCP caller reach the credential proxy outside a run. */
  credentialProxyOpen: boolean;
  role: SpaceRoleRef;
  permissions: Set<Permission>;
}

/**
 * The spaces where the caller holds a role (persona overlay included): the reach of every read
 * spanning spaces, of a file named by id (`requestFileAccess`) and of `packageAccessSpaces`. A
 * request pinned to a space (its credential, the space-pinned MCP endpoint, a dispatch acting in
 * one space) reaches that space only. A credential bound to a SET of spaces (`credentialSpaceIds`)
 * acts per request in ONE of them: the one the request entered, none when it entered none, so a
 * read by id answers the same through REST and every MCP door. A read crossing into another
 * organization names `orgRole`.
 */
export function callerReachableSpaces(
  c: Context<AppEnv>,
  orgId: string,
  orgRole: OrgRole | undefined = callerOrgRole(c, orgId),
  /** The space a read addresses (a `skill://` URI's): entered in place of the request's, only when the set holds it. */
  enters?: string,
): Promise<ReachableSpace[]> {
  const pin = dispatchPin(c)?.spaceId;
  const set = c.get("credentialSpaceIds");
  if (pin !== undefined || set === undefined) {
    return reachPinnedTo(c, orgId, orgRole, pin);
  }
  const entered = enters !== undefined && set.includes(enters) ? enters : c.get("space")?.id;
  return entered ? reachPinnedTo(c, orgId, orgRole, entered) : Promise.resolve([]);
}

/**
 * The spaces a request may still enter: a credential bound to a set reaches all of it here. Read
 * by the MCP admission, which picks the space a request enters and builds from this list the
 * spaces its tools may name (`mcpOrgSpaces.reachable`). The same list serves the connection's
 * `skills/list`, its `resources/read` of a `skill://` URI and its agent launch prompts, each read
 * in the space it names with the caller's set there: a skill or a prompt is not a file named by
 * id, and the chat records the space of a skill read through `resources/read` before the read, while a skill injected into the prompt records none.
 */
export function enterableSpaces(c: Context<AppEnv>, orgId: string): Promise<ReachableSpace[]> {
  return reachPinnedTo(c, orgId, callerOrgRole(c, orgId), dispatchPin(c)?.spaceId);
}

/**
 * The credential's own reach. A credential bound to a set reaches all of it, whichever space the
 * call entered. Any other credential keeps every pin, as {@link callerReachableSpaces} does. Read
 * by launch refusals (`lib/launch-spaces.ts`) and by placement outside the home
 * (`placementAccessSpaces`).
 */
export function credentialReachableSpaces(
  c: Context<AppEnv>,
  orgId: string,
): Promise<ReachableSpace[]> {
  const pin = c.get("credentialSpaceIds") === undefined ? dispatchPin(c)?.spaceId : undefined;
  return reachPinnedTo(c, orgId, callerOrgRole(c, orgId), pin);
}

function reachPinnedTo(
  c: Context<AppEnv>,
  orgId: string,
  orgRole: OrgRole | undefined,
  pin: string | undefined,
): Promise<ReachableSpace[]> {
  // Memoized per request, so a list spanning spaces and the package reach it
  // also reads (`packageAccessSpaces`) resolve it once. Keyed on the org, the
  // role (one request can ask about two organizations) and the pin.
  const cache = c.get("reachableSpacesCache") ?? new Map<string, Promise<ReachableSpace[]>>();
  if (!c.get("reachableSpacesCache")) c.set("reachableSpacesCache", cache);
  const key = `${orgId}:${orgRole}:${pin ?? ""}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = resolveReachableSpaces(c, orgId, orgRole, pin);
  cache.set(key, pending);
  return pending;
}

/** The read itself — {@link reachPinnedTo} is the memo in front of it. */
async function resolveReachableSpaces(
  c: Context<AppEnv>,
  orgId: string,
  orgRole: OrgRole | undefined,
  pin: string | undefined,
): Promise<ReachableSpace[]> {
  if (!orgRole) return [];
  const personalOwner = callerPersonalOwnerId(c, orgId);
  const entries = await listSpacesForPrincipal(
    orgId,
    orgRole,
    c.get("user").id,
    personalOwner,
    personaMemberships(personaFor(c, orgId)),
  );
  return entries.flatMap(({ space, role }) =>
    role && credentialAdmitsSpace(c, space.id) && (!pin || space.id === pin)
      ? [
          {
            id: space.id,
            name: space.name,
            isDefault: space.isDefault,
            visibility: space.visibility,
            defaultRole: space.defaultRole,
            ownerUserId: space.ownerUserId,
            personal: personalOwner !== null && space.ownerUserId === personalOwner,
            credentialProxyOpen: space.credentialProxyOpen,
            role,
            permissions: effectiveInSpace(c, role),
          },
        ]
      : [],
  );
}

/** A reachable space as the wire names it: the role by its wire name, the set as an array. */
export function toReachableSpaceGrant(
  space: Pick<
    ReachableSpace,
    "id" | "name" | "role" | "permissions" | "credentialProxyOpen" | "isDefault" | "personal"
  >,
): ReachableSpaceGrant {
  return {
    id: space.id,
    name: space.name,
    role: toSpaceRoleReference(space.role).name,
    permissions: [...space.permissions],
    credentialProxyOpen: space.credentialProxyOpen,
    isDefault: space.isDefault,
    personal: space.personal,
  };
}

/**
 * The caller's reach for a route that serves the organization as a whole: the
 * spaces of {@link callerReachableSpaces}, after refusing an end-user — it acts
 * in its own space only (RBAC spec §7.2), so it is refused before the route
 * reads any query parameter.
 */
export async function reachAcrossSpaces(
  c: Context<AppEnv>,
  orgId: string,
): Promise<ReachableSpace[]> {
  refuseEndUserAcrossSpaces(c);
  return callerReachableSpaces(c, orgId);
}

/**
 * {@link enterableSpaces} for a route that serves the organization as a whole: what a module
 * builds a caller's surface from (a credential bound to a set gets all of it).
 */
async function enterableAcrossSpaces(c: Context<AppEnv>, orgId: string): Promise<ReachableSpace[]> {
  refuseEndUserAcrossSpaces(c);
  return enterableSpaces(c, orgId);
}

function refuseEndUserAcrossSpaces(c: Context<AppEnv>): void {
  if (c.get("principalKind") === "end_user") {
    throw forbidden("An end-user cannot list across spaces");
  }
}

/** The caller's reach in `orgId` as a module reads it (`PlatformServices.reachableSpaces`). */
export async function reachedSpaces(c: Context<AppEnv>, orgId: string): Promise<ReachedSpaces> {
  return {
    spaces: (await enterableAcrossSpaces(c, orgId)).map(toReachableSpaceGrant),
    // The half every space's set above was computed from (`effectiveInSpace`).
    orgPermissions: [...(c.get("orgPermissions") ?? [])],
  };
}

/**
 * The preamble of every list spanning the spaces of `orgId`: one grant per reached space whose
 * effective set grants one of `permissions`. An end-user acts in its own space only, so it is
 * refused before the route reads any query parameter.
 */
export async function readableSpacesAcross(
  c: Context<AppEnv>,
  orgId: string,
  permissions: readonly Permission[],
): Promise<SpaceGrant[]> {
  const reachable = await reachAcrossSpaces(c, orgId);
  return reachable.flatMap((space) =>
    permissions.some((permission) => space.permissions.has(permission))
      ? [{ spaceId: space.id, permissions: space.permissions }]
      : [],
  );
}

/**
 * The refusal for a space the request's credential may not name (`credentialAdmitsSpace`). It
 * depends on the credential alone, never on the space, so it confirms nothing about an id. A
 * credential pinned to one space is told what it already knows, a 403 (the contract of API keys
 * and space-bound tokens); a credential bound to a SET of spaces gets the 404 a space
 * outside its reach gets everywhere else (`enterSpaceById`), so the set is not probed by status.
 * `spaceId` is `null` for a personal space the request would create.
 */
export function unnameableSpace(c: Context<AppEnv>, spaceId: string | null): ApiError {
  if (c.get("credentialSpaceId") !== undefined) {
    return forbidden("Credential scope does not include this space");
  }
  return notFound(
    spaceId ? `Space '${spaceId}' not found in this organization` : "Space not found",
  );
}

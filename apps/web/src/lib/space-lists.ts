// SPDX-License-Identifier: Apache-2.0

/**
 * The lists that span spaces in « Tous les espaces » and which spaces admit each: held with a role,
 * where the permission of the list's route holds.
 */

import { chatActsIn } from "@appstrate/core/chat-contract";
import { ALL_SPACES, type StudioSpace } from "./addresses";
import { grantsRoute, ROUTE_ACCESS, type RoutePath } from "./route-access";

/** Only `member` access enters: scoping to a listed `access: "none"` space 403s every request. */
export function isSpaceEnterable(space: { access: string }): boolean {
  return space.access === "member";
}

/**
 * Whether the permission set a page gates on has answered (`usePermissions().ready`): the
 * organization's once the organization is known; a page reading in a space (a Work address, a page
 * naming its read space) also waits for the space listing's first answer. A space the answered
 * listing does not show (gone, left, never held) is answered too: nothing is granted there, as the
 * scope gate refuses it, never a wait that would hold a skeleton forever.
 */
export function permissionSetReady({
  orgKnown,
  readsInSpace,
  listingLoading,
}: {
  orgKnown: boolean;
  readsInSpace: boolean;
  listingLoading: boolean;
}): boolean {
  return orgKnown && (!readsInSpace || !listingLoading);
}

/** What the Studio scope gate answers on an address's space segment. */
export type StudioScopeVerdict = "accepted" | "pending" | "refused";

/**
 * The Studio scope gate's verdict (`SpaceScopeGate`), and the only scope the Work shell remembers:
 * a segment the grammar refuses (`null`) is refused, `all` always opens, a space once the listing
 * shows it enterable; `failed`, the listing's read failed.
 */
export function studioScopeVerdict(
  space: StudioSpace | null,
  spaces: readonly { id: string; access: string }[] | undefined,
  failed: boolean,
): StudioScopeVerdict {
  if (space === null) return "refused";
  if (space === ALL_SPACES) return "accepted";
  if (!spaces) return failed ? "refused" : "pending";
  return spaces.some((s) => s.id === space && isSpaceEnterable(s)) ? "accepted" : "refused";
}

/**
 * The Work scope a remembered one opens (spec §5.3: what `/o/<org>` opens, where the Organization
 * shell's links into the Work shell lead): the remembered scope unless the scope gate refuses it
 * (a space left, deleted or no longer entered), « Tous les espaces » then and when none is
 * remembered. A space the listing has not judged yet stays.
 */
export function rememberedStudioScope(
  last: StudioSpace | null,
  spaces: readonly { id: string; access: string }[] | undefined,
  failed: boolean,
): StudioSpace {
  return last !== null && studioScopeVerdict(last, spaces, failed) !== "refused"
    ? last
    : ALL_SPACES;
}

/**
 * Where the Organization and Account shells' « Retour » may lead (spec §6.6): a Work address the
 * scope gate accepts, never one it refuses or has not judged yet.
 */
export function workReturnAddress(verdict: StudioScopeVerdict, address: string): string | null {
  return verdict === "accepted" ? address : null;
}

/** A route its permissions open, which a space's permission set can therefore admit. */
type PermissionRoute = {
  [P in RoutePath]: (typeof ROUTE_ACCESS)[P] extends { anyOf: readonly string[] } ? P : never;
}[RoutePath];

const LIST_ROUTE = {
  runs: "/o/:org/s/:space/runs",
  schedules: "/o/:org/s/:space/schedules",
  files: "/o/:org/s/:space/files",
  agents: "/o/:org/s/:space/agents",
  skills: "/o/:org/s/:space/skills",
  integrations: "/o/:org/s/:space/integrations",
} as const satisfies Record<string, PermissionRoute>;

export type SpaceList = keyof typeof LIST_ROUTE;
const SPACE_LISTS = Object.keys(LIST_ROUTE) as SpaceList[];

/** What the caller may do in one space: its effective set there, the org-level grants included. */
export type SpaceGate = (permission: string) => boolean;

/** What a space admits: its gate, and the space for what the gate does not carry (the Studio). */
type SpaceAdmits = (can: SpaceGate, space: { shows_studio: boolean }) => boolean;

/** A route's declaration, read uniformly: the permissions that open it, if any. */
const accessOf = (path: RoutePath) =>
  ROUTE_ACCESS[path] as { anyOf?: readonly string[]; spansSpaces?: boolean };

/** A space admits a route where its gate opens it. */
const routeAdmits =
  (path: RoutePath): SpaceAdmits =>
  (can, space) =>
    grantsRoute(path, can, space.shows_studio);

/** A space admits a list where its gate grants the list route's own permissions, Studio or not. */
export const listAdmits =
  (list: SpaceList): ((can: SpaceGate) => boolean) =>
  (can) =>
    ROUTE_ACCESS[LIST_ROUTE[list]].anyOf.some(can);

/** The product a list is shown in: the Studio's screens also ask each space for the Studio. */
export type ListSurface = "studio" | "chat";

export const listAdmitsOn = (list: SpaceList, surface: ListSurface): SpaceAdmits =>
  surface === "chat" ? listAdmits(list) : routeAdmits(LIST_ROUTE[list]);

interface ListedSpace {
  id: string;
  access: string;
  permissions: readonly string[];
  /** Whether the caller's role shows the Studio's screens in this space. */
  shows_studio: boolean;
}

/** The API projects each space's effective grants, including the caller's organization grants. */
export function spacesWhere<S extends ListedSpace>(
  spaces: readonly S[] | undefined,
  admits: (can: SpaceGate, space: S) => boolean,
): S[] {
  return (spaces ?? []).filter(
    (space) =>
      isSpaceEnterable(space) &&
      admits((permission) => space.permissions.includes(permission), space),
  );
}

/** Whether `permission` holds in a row's space: the working space's gate, or the row's own. */
export function grantsInRowSpace(
  rowSpaceId: string | undefined,
  workingSpaceId: string | null,
  can: SpaceGate,
  spaces: readonly ListedSpace[] | undefined,
  permission: string,
): boolean {
  if (!rowSpaceId || rowSpaceId === workingSpaceId) return can(permission);
  const space = spaces?.find((s) => s.id === rowSpaceId);
  return !!space && isSpaceEnterable(space) && space.permissions.includes(permission);
}

/**
 * Whether `permission` holds in `spaceId` among the spaces held with a role, or in any of them for
 * a row of no one space (an org-wide row an account page lists): judged by the row, never by the
 * working space.
 */
export function grantedForRow(
  spaces: readonly ListedSpace[] | undefined,
  spaceId: string | null,
  permission: string,
): boolean {
  return (
    spacesWhere(spaces, (can, space) => (!spaceId || space.id === spaceId) && can(permission))
      .length > 0
  );
}

/** « Tous les espaces » is offered from two spaces granting at least one list's own permissions. */
export function allSpacesOffered(spaces: readonly ListedSpace[] | undefined): boolean {
  const admits: SpaceAdmits = (can) => SPACE_LISTS.some((list) => listAdmits(list)(can));
  return spacesWhere(spaces, admits).length >= 2;
}

const listOf = (path: RoutePath) => SPACE_LISTS.find((list) => LIST_ROUTE[list] === path);

/**
 * One row of a list: the list's route followed by a parameter (`…/schedules/:id`,
 * `…/agents/:scope/:name`, …). `…/integrations/new/mcp` creates: no row.
 */
export function isListRow(path: RoutePath | undefined): boolean {
  return path !== undefined && SPACE_LISTS.some((list) => path.startsWith(`${LIST_ROUTE[list]}/:`));
}

const ofList = (path: RoutePath) => listOf(path) !== undefined || isListRow(path);

/** A route that reads every space under « Tous les espaces » (`spansSpaces`: the chat). */
const spansSpaces = (path: RoutePath) => accessOf(path).spansSpaces === true;

/**
 * In « Tous les espaces » a route that spans spaces opens where some space admits it, whatever the
 * working space grants: a route declared so (`spansSpaces`: the chat), a list's route and one of
 * its rows (each judged by its own permissions): a row may be any reached space's, and its page
 * reopens in that space. `undefined` for any other route and in a space, which the working space
 * decides, as does every route before the space listing has answered.
 */
export function spanningRouteVerdict(
  path: RoutePath,
  spaces: readonly ListedSpace[] | undefined,
  spanning: boolean,
): "granted" | "denied" | undefined {
  const spans = spanning && (spansSpaces(path) || ofList(path));
  // An `open` route (a file) is granted by its own declaration.
  if (!spans || !spaces || !accessOf(path).anyOf) return undefined;
  const admits = routeAdmits(path);
  return spacesWhere(spaces, admits).length > 0 ? "granted" : "denied";
}

/**
 * The spaces the chat acts in, as the backend's acting set judges them: held with
 * a role, the caller's gate granting the chat's acting permissions there.
 */
export function actingSpaces<S extends ListedSpace>(spaces: readonly S[] | undefined): S[] {
  return (spaces ?? []).filter((space) => isSpaceEnterable(space) && chatActsIn(space.permissions));
}

/**
 * What the chat may do, as the module's `can` reads it: `permission` holds in some space where the
 * chat may act. The working space's grants do not decide: a conversation acts in the spaces the
 * caller names.
 */
export function grantedInSomeActingSpace(
  spaces: readonly ListedSpace[] | undefined,
  permission: string,
): boolean {
  return actingSpaces(spaces).some((space) => space.permissions.includes(permission));
}

/**
 * Whether the reader may remove the pins or defaults naming `conn` (its delete answers 409 until
 * then): judged in the row's space, any space they reach for an org-wide row. `spaces` is the
 * listing of the row's own organization.
 */
export function connectionRowConfigures(
  conn: { space: { id: string } | null },
  spaces: readonly ListedSpace[] | undefined,
): boolean {
  return grantedForRow(spaces, conn.space?.id ?? null, "integrations:configure");
}

/**
 * Whether the Studio page `path` opens in one scope of an organization, judged by that
 * organization's space listing alone: in the space `spaceId` names, or, `null` (« Tous les
 * espaces »), in some space. For a page whose address names no organization (`useCanReach` judges
 * the address's own).
 */
export function opensInScope(
  path: RoutePath,
  spaces: readonly ListedSpace[] | undefined,
  spaceId: string | null,
): boolean {
  const admits = routeAdmits(path);
  return (
    spacesWhere(spaces, (can, space) => (!spaceId || space.id === spaceId) && admits(can, space))
      .length > 0
  );
}

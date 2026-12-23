// SPDX-License-Identifier: Apache-2.0

/**
 * The lists that span spaces in « Tous les espaces » and which spaces admit each: held with a role,
 * where the permission of the list's route holds.
 */

import { chatActsIn } from "@appstrate/core/chat-contract";
import { ALL_SPACES, type StudioSpace } from "./addresses";
import { grantsRoute, readsAcrossSpaces, ROUTE_ACCESS, type RoutePath } from "./route-access";

/** Only `member` access enters: scoping to a listed `access: "none"` space 403s every request. */
export function isSpaceEnterable(space: { access: string }): boolean {
  return space.access === "member";
}

/** The order the switcher lists spaces in: the personal space first. */
export function personalFirst(a: { personal?: boolean }, b: { personal?: boolean }): number {
  return Number(Boolean(b.personal)) - Number(Boolean(a.personal));
}

/**
 * A space the answered listing does not show is answered (nothing granted), never a wait that
 * would hold a skeleton forever.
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

export type StudioScopeVerdict = "accepted" | "pending" | "refused";

/** The scope gate's verdict, and the only scope the Work shell remembers. */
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

/** The remembered scope unless the gate refuses it, then « Tous les espaces »; an unjudged space stays. */
export function rememberedStudioScope(
  last: StudioSpace | null,
  spaces: readonly { id: string; access: string }[] | undefined,
  failed: boolean,
): StudioSpace {
  return last !== null && studioScopeVerdict(last, spaces, failed) !== "refused"
    ? last
    : ALL_SPACES;
}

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

/** The caller's effective set in one space, the org-level grants included. */
export type SpaceGate = (permission: string) => boolean;

type SpaceAdmits = (can: SpaceGate, space: { shows_studio: boolean }) => boolean;

const accessOf = (path: RoutePath) =>
  ROUTE_ACCESS[path] as { anyOf?: readonly string[]; spansSpaces?: boolean };

const routeAdmits =
  (path: RoutePath): SpaceAdmits =>
  (can, space) =>
    grantsRoute(path, can, space.shows_studio);

/** A list's own permissions, Studio or not (the chat lists too). */
export const listAdmits =
  (list: SpaceList): ((can: SpaceGate) => boolean) =>
  (can) =>
    ROUTE_ACCESS[LIST_ROUTE[list]].anyOf.some(can);

export type ListSurface = "studio" | "chat";

export const listAdmitsOn = (list: SpaceList, surface: ListSurface): SpaceAdmits =>
  surface === "chat" ? listAdmits(list) : routeAdmits(LIST_ROUTE[list]);

interface ListedSpace {
  id: string;
  access: string;
  permissions: readonly string[];
  shows_studio: boolean;
}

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

/** The working space's gate for its own rows, the row's listed grants for another space's. */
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

export function grantedForRow(
  spaces: readonly ListedSpace[] | undefined,
  spaceId: string | null,
  permission: string,
): boolean {
  return admittedIn(spaces, spaceId, (can) => can(permission));
}

function admittedIn(
  spaces: readonly ListedSpace[] | undefined,
  spaceId: string | null,
  admits: SpaceAdmits,
): boolean {
  return (
    spacesWhere(spaces, (can, space) => (!spaceId || space.id === spaceId) && admits(can, space))
      .length > 0
  );
}

export function allSpacesOffered(spaces: readonly ListedSpace[] | undefined): boolean {
  const admits: SpaceAdmits = (can) => SPACE_LISTS.some((list) => listAdmits(list)(can));
  return spacesWhere(spaces, admits).length >= 2;
}

const listOf = (path: RoutePath) => SPACE_LISTS.find((list) => LIST_ROUTE[list] === path);

/** A list's route followed by a parameter (`…/schedules/:id`); `…/integrations/new/mcp` is none. */
export function isListRow(path: RoutePath | undefined): boolean {
  return path !== undefined && SPACE_LISTS.some((list) => path.startsWith(`${LIST_ROUTE[list]}/:`));
}

const ofList = (path: RoutePath) => listOf(path) !== undefined || isListRow(path);

const spansSpaces = (path: RoutePath) => accessOf(path).spansSpaces === true;

/**
 * In « Tous les espaces » a route spanning spaces (the chat, a list, a row) opens where some space
 * admits it; a package's page (`readsAcrossSpaces`) does in a space too. `undefined` elsewhere and
 * before the listing answers: the working space decides.
 */
export function spanningRouteVerdict(
  path: RoutePath,
  spaces: readonly ListedSpace[] | undefined,
  spanning: boolean,
): "granted" | "denied" | undefined {
  const spans = readsAcrossSpaces(path) || (spanning && (spansSpaces(path) || ofList(path)));
  // An `open` route (a file) is granted by its own declaration.
  if (!spans || !spaces || !accessOf(path).anyOf) return undefined;
  const admits = routeAdmits(path);
  return spacesWhere(spaces, admits).length > 0 ? "granted" : "denied";
}

/** The spaces the chat acts in, as the backend's acting set judges them. */
export function actingSpaces<S extends ListedSpace>(spaces: readonly S[] | undefined): S[] {
  return (spaces ?? []).filter((space) => isSpaceEnterable(space) && chatActsIn(space.permissions));
}

export function grantedInSomeActingSpace(
  spaces: readonly ListedSpace[] | undefined,
  permission: string,
): boolean {
  return actingSpaces(spaces).some((space) => space.permissions.includes(permission));
}

/** Whether the reader may remove the pins naming `conn` (its delete answers 409 until then). */
export function connectionRowConfigures(
  conn: { space: { id: string } | null },
  spaces: readonly ListedSpace[] | undefined,
): boolean {
  return grantedForRow(spaces, conn.space?.id ?? null, "integrations:configure");
}

/** Whether the reader opens an integration's page in this space and may connect an account there. */
export function connectsInSpace(
  spaces: readonly ListedSpace[] | undefined,
  spaceId: string,
): boolean {
  const opens = routeAdmits("/o/:org/s/:space/integrations/:scope/:name");
  return admittedIn(
    spaces,
    spaceId,
    (can, space) => can("integrations:connect") && opens(can, space),
  );
}

/**
 * For a page whose address names no organization: judged by that organization's listing alone, in
 * any of its spaces for a package's page (`readsAcrossSpaces`).
 */
export function opensInScope(
  path: RoutePath,
  spaces: readonly ListedSpace[] | undefined,
  spaceId: string | null,
): boolean {
  return admittedIn(spaces, readsAcrossSpaces(path) ? null : spaceId, routeAdmits(path));
}

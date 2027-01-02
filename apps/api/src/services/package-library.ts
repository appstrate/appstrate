// SPDX-License-Identifier: Apache-2.0

import type { ReachAccessWire } from "@appstrate/shared-types";
import type { Context } from "hono";
import { eq, and, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  organizationMembers,
  packageTypeValues,
  type PackageType,
  packageDistTags,
  packages,
  spacePackages,
  spaces,
  user,
} from "@appstrate/db/schema";
import { orgOrSystemFilter, notEphemeralFilter, getPackageIcon } from "../lib/package-helpers.ts";
import { readAgentMessage, type AgentMessageDeclaration } from "@appstrate/core/agent-message";
import { asRecord } from "@appstrate/core/safe-json";
import type { IntegrationManifest, IntegrationSourceKind } from "@appstrate/core/integration";
import { sourceKindOrNone } from "./integration-manifest-helpers.ts";
import {
  packagePermission,
  spacePackagePermission,
  type CorePermission,
} from "@appstrate/core/permissions";
import {
  callerMayOffer,
  homeWireForCaller,
  packageAccessSpaces,
  placementAccessSpaces,
} from "../lib/package-access.ts";
import { callerPermissions } from "../lib/permissions.ts";
import { notFound } from "../lib/errors.ts";
import {
  isActiveEverywhereByDefault,
  isActiveHere,
  placementVia,
  type PlacedPackage,
  type PlacementVia,
} from "./package-activation.ts";
import { listRuntimeBoundSystemIntegrationIds } from "./system-packages.ts";
import { sharerView } from "./package-shares.ts";
import type { AppEnv } from "../types/index.ts";
import { callerPersonalOwnerId } from "../lib/view-as.ts";
import {
  isPackageReadableInSpace,
  listOfferedPackageIds,
  reachesHereFor,
} from "./package-placement.ts";
import { isExplicitPlacement } from "./package-org-offers.ts";
import { reachAccessWire, spaceKind } from "./space-reach.ts";
import { countDependentAgents } from "./package-items/crud.ts";

/** Whether the space RUNS what it was placed. */
type PlacementState = "active" | "inactive" | "none";

/** One (package, space) cell of the library map. */
interface Placement {
  space_id: string;
  via: PlacementVia;
  state: PlacementState;
  /** Who placed it (`shared` only); `null` for a row a home move left or a gone account. */
  shared_by: { user_id: string; name: string } | null;
}

/**
 * Whether the caller may switch a package on/off in one space, as the
 * `…/packages` routes judge it: `not_shareable` = not placed
 * there and either no `<type>:share` in its home or a personal space (never a placement target); `forbidden` = the `activate`/`deactivate` grant is
 * missing (a personal space's owner needs none); `runtime_bound` = a deactivate
 * of a system integration serving the run's own tools, which stays active
 * everywhere whatever the role.
 */
type ActivationVerdict = "allowed" | "not_shareable" | "forbidden" | "runtime_bound";

/** The two verdicts of one (package, space) pair, for every space the library lists. */
interface ActivationCell {
  spaceId: string;
  activate: ActivationVerdict;
  deactivate: ActivationVerdict;
}

type PackageAccessAction = "set_axis" | "choose_spaces";

function accessActions(setAxis: boolean, chooseSpaces: boolean): PackageAccessAction[] {
  return [
    ...(setAxis ? (["set_axis"] as const) : []),
    ...(chooseSpaces ? (["choose_spaces"] as const) : []),
  ];
}

interface LibraryPackage {
  id: string;
  type: string;
  source: string;
  name: string;
  description: string;
  /** An integration's logo (its manifest `icon`); `null` for the other types. */
  icon: string | null;
  /** An integration's `source.kind`, as its index row says it; `null` for the other types. */
  source_kind: IntegrationSourceKind | null;
  /** The message an agent takes, as its index row says it; `null` for the other types. */
  message: AgentMessageDeclaration | null;
  home_space_id: string | null;
  home_writable: boolean;
  home_deletable: boolean;
  /** Its whole access as `PUT …/access` takes it, the spaces that route lets the caller name. */
  access: ReachAccessWire;
  /** What THIS caller may change through `PUT …/access`: `set_axis` the team axis (widening a homed package needs a published version), `choose_spaces` its `space_ids`. */
  allowed_actions: PackageAccessAction[];
  /** Active in every space by the deployment's default: an offer would change nothing. */
  active_by_default: boolean;
  /** Agents of the whole organization declaring it a dependency, whatever space they sit in. */
  used_by_agents: number;
  /** The caller's own assistant: nobody else reads a row of one. */
  is_assistant: boolean;
  placements: Placement[];
  activation: ActivationCell[];
}

/**
 * The library: a map of placements, one row per package and one `placements`
 * entry per readable space it is placed in. `via` says why it is there, `state`
 * whether the space runs it (`active`, `inactive` = row off, `none` = no row and
 * default off). `GET /api/library` spans every readable space;
 * `GET /api/spaces/{id}/library` narrows to one. A package with no placement is
 * still listed when the caller could place it (`<type>:share` in its home), but
 * never into a personal destination.
 */
export function getPackageLibrary(c: Context<AppEnv>, spaceId?: string) {
  return readPackageLibrary(c, spaceId);
}

/**
 * One package's detail read: the library narrowed to `packageId`, its placements judged under
 * `grant` — the permission the calling route checked (`integrations:configure` for the settings
 * PATCH, which does not imply `integrations:read`), in place of the type's read grant.
 */
type PackageDetailSelection = { packageId: string; grant: CorePermission };

async function readPackageLibrary(
  c: Context<AppEnv>,
  spaceId?: string,
  detail?: PackageDetailSelection,
) {
  const orgId = c.get("orgId");
  const packageIds = detail ? [detail.packageId] : undefined;

  const accessible = await packageAccessSpaces(c);
  // `access.space_ids` names what `PUT …/access` can name: a credential bound to a set of spaces
  // reads in the space it entered but places across its whole set.
  const nameableSpaces = await placementAccessSpaces(c);
  const nameable = new Set(nameableSpaces.map((space) => space.id));
  const kindOf = new Map(
    [...accessible, ...nameableSpaces].map((space) => [space.id, spaceKind(space)]),
  );
  // The caller's own personal space takes no activation grant: ownership authorizes
  // (`coarseSpacePackageGate`, `routes/spaces.ts`).
  const personalOwnerId = callerPersonalOwnerId(c);
  const runtimeBound = new Set(listRuntimeBoundSystemIntegrationIds());
  const activationVerdict = (
    pkg: PlacedPackage,
    space: (typeof accessible)[number],
    placed: boolean,
    shareable: boolean,
    next: boolean,
  ): ActivationVerdict => {
    const type = pkg.type as PackageType;
    if (!next && type === "integration" && runtimeBound.has(pkg.id)) return "runtime_bound";
    if (!placed && (!shareable || space.ownerUserId !== null)) return "not_shareable";
    const ownSpace = space.ownerUserId !== null && space.ownerUserId === personalOwnerId;
    if (ownSpace) return "allowed";
    return space.permissions.has(spacePackagePermission(type, next ? "activate" : "deactivate"))
      ? "allowed"
      : "forbidden";
  };
  const target = spaceId ? accessible.find((space) => space.id === spaceId) : undefined;
  // The spaces whose library this caller reads: those it reaches AND holds
  // `spaces:read` in — the per-space route's own guard, so the organization
  // form is exactly the union of the space forms (an owner or admin holds it
  // everywhere). The space form's route has already checked it for its space.
  const visibleSpaces = spaceId
    ? accessible.filter((space) => space.id === spaceId)
    : accessible.filter((space) => space.permissions.has("spaces:read"));
  const visibleIds = new Set(visibleSpaces.map((space) => space.id));
  const accessibleIds = accessible.map((space) => space.id);
  const joinedIds = [...new Set([...accessibleIds, ...nameable])];
  const orgSpaces = visibleSpaces
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map(({ id, name, isDefault }) => ({ id, name, isDefault }));
  // A PERSONAL space is its owner's: nobody places a package there on their
  // behalf, so it never makes an unplaced package a candidate (below). What the
  // space RUNS is not narrowed here: a system package is placed in every space,
  // personal ones included, and its `state` is the activation rule's answer.
  // Per type, the spaces whose placements this caller may see at all: read
  // permission for that type, and — in the space form — the requested space
  // alone. A personal target additionally hides every other space, since its
  // page is its owner's and nobody else's.
  const readableSpaceIds = new Map<PackageType, Set<string>>(
    packageTypeValues.map((type) => [
      type,
      new Set(
        accessible
          .filter(
            (space) =>
              (!target?.ownerUserId || space.id === target.id) &&
              visibleIds.has(space.id) &&
              space.permissions.has(detail?.grant ?? packagePermission(type, "read")),
          )
          .map((space) => space.id),
      ),
    ]),
  );

  // One read for the map. The sharer is named only while still an org member:
  // the membership join is the filter (see `sharerView`).
  const rows = await db
    .select({
      id: packages.id,
      type: packages.type,
      source: packages.source,
      homeSpaceId: packages.homeSpaceId,
      draftManifest: packages.draftManifest,
      spaceId: spacePackages.spaceId,
      enabled: spacePackages.enabled,
      placedByOffer: spacePackages.placedByOffer,
      sharedBy: spacePackages.sharedBy,
      sharerName: user.name,
      assistantSpaceId: spaces.id,
    })
    .from(packages)
    .leftJoin(spaces, eq(spaces.assistantPackageId, packages.id))
    .leftJoin(
      spacePackages,
      and(
        eq(spacePackages.packageId, packages.id),
        // Scope to org spaces only — never leak placement state from another org.
        inArray(spacePackages.spaceId, joinedIds),
      ),
    )
    .leftJoin(
      organizationMembers,
      and(
        eq(organizationMembers.userId, spacePackages.sharedBy),
        eq(organizationMembers.orgId, orgId),
      ),
    )
    .leftJoin(user, eq(user.id, organizationMembers.userId))
    .where(
      and(
        orgOrSystemFilter(orgId),
        notEphemeralFilter(),
        detail ? eq(packages.id, detail.packageId) : undefined,
      ),
    )
    .orderBy(packages.id);

  const [offered, usedBy] = await Promise.all([
    listOfferedPackageIds(orgId, packageIds),
    // Organization-wide, as the deletion it announces is refused. A detail read projects no
    // count (`packageAvailabilityIn`), so it counts nothing.
    detail ? new Map<string, number>() : countDependentAgents(orgId),
  ]);
  const reachSpaceIds = new Set<string>();
  for (const set of readableSpaceIds.values()) for (const id of set) reachSpaceIds.add(id);
  for (const space of visibleSpaces) reachSpaceIds.add(space.id);
  const reached = await reachesHereFor([...new Set(rows.map((row) => row.id))], [...reachSpaceIds]);

  /** packageId → spaceId → the row's switches, for the rows the caller's spaces hold. */
  const placementRows = new Map<
    string,
    Map<
      string,
      {
        enabled: boolean;
        placedByOffer: boolean;
        sharedBy: { user_id: string; name: string } | null;
      }
    >
  >();
  for (const row of rows) {
    if (!row.spaceId) continue;
    let bySpace = placementRows.get(row.id);
    if (!bySpace) placementRows.set(row.id, (bySpace = new Map()));
    bySpace.set(row.spaceId, {
      enabled: row.enabled!,
      placedByOffer: row.placedByOffer!,
      sharedBy: sharerView(row),
    });
  }

  // One row per package: the join above repeats a package once per placement
  // row, and the projection below reads the whole map at once.
  const catalogue = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!catalogue.has(row.id)) catalogue.set(row.id, row);

  // The offer door's version precondition, for every homed package at once.
  const homedIds = [...catalogue.values()]
    .filter((row) => row.source !== "system")
    .map((r) => r.id);
  const published = new Set(
    homedIds.length === 0
      ? []
      : (
          await db
            .select({ packageId: packageDistTags.packageId })
            .from(packageDistTags)
            .where(
              and(eq(packageDistTags.tag, "latest"), inArray(packageDistTags.packageId, homedIds)),
            )
        ).map((tag) => tag.packageId),
  );

  const grouped: Record<string, LibraryPackage[]> = {
    agent: [],
    skill: [],
    integration: [],
  };

  for (const row of catalogue.values()) {
    const type = row.type as PackageType;
    const readable = readableSpaceIds.get(type);
    if (!readable?.size) continue;
    const home = homeWireForCaller(row, accessible);
    const isAssistant = row.assistantSpaceId !== null;
    // An assistant goes in no other hands (`assertNotAssistant`), its owner's grants aside.
    const shareable = home.home_shareable && !isAssistant;
    const rowsBySpace = placementRows.get(row.id);

    const isOffered = offered.has(row.id);
    const activeByDefault = isActiveEverywhereByDefault({ id: row.id, type, source: row.source });
    const pkgIn = (spaceId: string) => ({
      ...row,
      type,
      offerReachesHere: reached.get(spaceId)?.has(row.id) ?? false,
    });
    const placements: Placement[] = [];
    for (const space of readable) {
      const placementRow = rowsBySpace?.get(space);
      const pkg = pkgIn(space);
      const via = placementVia(pkg, space, placementRow);
      if (via === null) continue;
      placements.push({
        space_id: space,
        via,
        state: placementState(pkg, space, placementRow),
        shared_by: via === "shared" ? (placementRow?.sharedBy ?? null) : null,
      });
    }
    placements.sort((a, b) => a.space_id.localeCompare(b.space_id));

    // Unplaced packages are listed only as candidates the caller could place
    // (`<type>:share` in the home), never into a personal destination alone.
    const proposable = [...readable].some((space) => kindOf.get(space) === "team");
    if (placements.length === 0 && !(proposable && shareable)) continue;

    const placedIn = new Set(placements.map((placement) => placement.space_id));
    const activation = visibleSpaces.map((space): ActivationCell => {
      const pkg = pkgIn(space.id);
      const placed = placedIn.has(space.id);
      return {
        spaceId: space.id,
        activate: activationVerdict(pkg, space, placed, shareable, true),
        deactivate: activationVerdict(pkg, space, placed, shareable, false),
      };
    });

    const m = asRecord(row.draftManifest);
    grouped[row.type]?.push({
      id: row.id,
      type: row.type,
      source: row.source,
      // ONE contract for the home group, computed server-side (RBAC spec §6.9,
      // §6.10): the home's id only when this caller reaches that space, and the
      // write and delete verdicts; the share verdict is `choose_spaces` below.
      home_space_id: home.home_space_id,
      home_writable: home.home_writable,
      home_deletable: home.home_deletable,
      access: reachAccessWire({
        allTeamSpaces: isOffered,
        spaceIds: [...(rowsBySpace ?? [])]
          .filter(
            ([spaceId, placement]) =>
              nameable.has(spaceId) &&
              isExplicitPlacement(row, { ...placement, spaceId, kind: kindOf.get(spaceId)! }),
          )
          .map(([spaceId]) => spaceId)
          .sort(),
      }),
      // The axis rule of `PUT …/access`: the role and ceiling (`callerMayOffer`), the home's
      // `share` (never an assistant's) and, before a homed package's offer reaches a new kind of
      // space, a published version; a system package already active by default takes no new offer.
      // The spaces need the home's `share` alone.
      allowed_actions: accessActions(
        callerMayOffer(c, type) &&
          (row.source === "system"
            ? isOffered || !activeByDefault
            : shareable && (isOffered || published.has(row.id))),
        shareable,
      ),
      active_by_default: activeByDefault,
      used_by_agents: usedBy.get(row.id) ?? 0,
      is_assistant: isAssistant,
      name: typeof m.display_name === "string" ? m.display_name : row.id,
      description: typeof m.description === "string" ? m.description : "",
      icon: row.type === "integration" ? getPackageIcon(row) : null,
      source_kind: row.type === "integration" ? sourceKindOrNone(m as IntegrationManifest) : null,
      message: row.type === "agent" ? readAgentMessage(m) : null,
      placements,
      activation,
    });
  }

  return {
    object: "library" as const,
    spaces: orgSpaces,
    packages: grouped,
  };
}

/**
 * Does this space RUN the package? A PROJECTION of the one rule
 * (`isActiveHere`, `services/package-activation.ts`), not a second statement of
 * it: that rule answers `active`, and the other two labels only say why it
 * answered no — `inactive` a row saying `false` (a system package included,
 * because a switch that changes nothing is worse than no switch), `none` no row
 * at all.
 */
function placementState(
  pkg: PlacedPackage,
  spaceId: string,
  row: { enabled: boolean; placedByOffer: boolean } | undefined,
): PlacementState {
  return isActiveHere(pkg, spaceId, row) ? "active" : row ? "inactive" : "none";
}

/**
 * What the library says about ONE package in ONE space, for every package type — a projection of
 * {@link getPackageLibrary}, never a second computation. A package the library does not place
 * there for this caller is a 404.
 */
export async function packageAvailabilityIn(
  c: Context<AppEnv>,
  packageId: string,
  spaceId: string,
  grant: CorePermission,
) {
  const library = await readPackageLibrary(c, spaceId, { packageId, grant });
  const entry = Object.values(library.packages).flat()[0];
  const placement = entry?.placements.find((p) => p.space_id === spaceId);
  if (!entry || !placement) {
    throw notFound(`Package '${packageId}' not found in this organization`);
  }
  const { space_id: _space, ...here } = placement;
  return {
    ...here,
    access: entry.access,
    allowed_actions: entry.allowed_actions,
    active_by_default: entry.active_by_default,
  };
}

/**
 * A package detail's `availability` in the request's space: `null` where the package is not placed
 * there, absent where the caller lacks `<type>:read` there (the grant the library lists to), else
 * {@link packageAvailabilityIn}. `placedHere`: the placement verdict when the caller already read it.
 */
export async function detailAvailability(
  c: Context<AppEnv>,
  packageId: string,
  type: PackageType,
  placedHere?: boolean,
): Promise<{ availability?: Awaited<ReturnType<typeof packageAvailabilityIn>> | null }> {
  const spaceId = c.get("spaceId");
  const placed = placedHere ?? (await isPackageReadableInSpace(spaceId, packageId));
  if (!placed) return { availability: null };
  const grant = packagePermission(type, "read");
  if (!callerPermissions(c).has(grant)) return {};
  return { availability: await packageAvailabilityIn(c, packageId, spaceId, grant) };
}

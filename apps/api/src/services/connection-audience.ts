// SPDX-License-Identifier: Apache-2.0

/**
 * Who a connection reaches, for its owner (`ConnectionAudience` in the OpenAPI spec states the
 * rule): each space's headcount, and the people its member list would name to the owner there,
 * never tied to a person of another space.
 */

import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationConnections as c, organizationMembers, spaces } from "@appstrate/db/schema";
import { forbidden, notFound } from "../lib/errors.ts";
import { allTeamSpaceIds, connectionActions } from "./connection-reach.ts";
import { shareableSpaces, visibleTo, type EditInput } from "./connection-shares.ts";
import { loadConnectionShares } from "./integration-connections.ts";
import { listMembersOfSpaces, memberRowsShown } from "./space-members.ts";

interface AudiencePerson {
  id: string;
  name: string;
}

interface AudienceSpace {
  id: string;
  open: boolean;
  member_count: number | null;
  people: AudiencePerson[];
}

export interface ConnectionAudience {
  object: "connection_audience";
  spaces: AudienceSpace[];
}

/**
 * The audience of `connectionId` for its owner: the team spaces it may be shared into, those it
 * is shared into, and, when the owner may turn `all_team_spaces` on, every team space its minting
 * client reaches. 404 for a row the caller does not reach, 403 for one it reaches without owning.
 */
export async function connectionAudience(input: EditInput): Promise<ConnectionAudience> {
  const { caller, connectionId } = input;
  const [row] = await db.select().from(c).where(visibleTo(input)).limit(1);
  if (!row) throw notFound(`Connection '${connectionId}' not found`);
  const [member] = row.userId
    ? await db
        .select({ role: organizationMembers.role })
        .from(organizationMembers)
        .where(
          and(eq(organizationMembers.orgId, row.orgId), eq(organizationMembers.userId, row.userId)),
        )
    : [];
  const orgRole = member?.role ?? null;
  const actions = connectionActions(row, caller, false, orgRole);
  if (!actions.includes("share") || !orgRole) {
    throw forbidden("Only the connection owner can read who it reaches");
  }

  const [shareable, shared, axis, seen] = await Promise.all([
    shareableSpaces(caller, [row], new Map([[row.orgId, orgRole]])).then(
      (found) => found.get(row.id) ?? [],
    ),
    loadConnectionShares(db, [row.id]).then((found) => found.get(row.id) ?? []),
    actions.includes("share_all_team_spaces") ? allTeamSpaceIds(db, row) : Promise.resolve([]),
    caller.spacesSeen(row.orgId, orgRole),
  ]);
  const spaceIds = [...new Set([...shareable.map((space) => space.id), ...shared, ...axis])].filter(
    (id) => caller.admitsSpace(id),
  );
  if (spaceIds.length === 0) {
    return { object: "connection_audience", spaces: [] };
  }

  const visibility = await db
    .select({ id: spaces.id, visibility: spaces.visibility })
    .from(spaces)
    .where(and(eq(spaces.orgId, row.orgId), inArray(spaces.id, spaceIds)));
  const open = new Set(visibility.filter((s) => s.visibility === "open").map((s) => s.id));
  const permissionsOf = new Map(seen.map((space) => [space.id, space.permissions]));
  const members = (
    await listMembersOfSpaces(
      row.orgId,
      spaceIds.filter((id) => !open.has(id)).map((spaceId) => ({ spaceId, includeImplicit: true })),
    )
  ).filter((entry) => entry.userId !== row.userId);

  return {
    object: "connection_audience",
    spaces: spaceIds.map((id) => {
      if (open.has(id)) return { id, open: true, member_count: null, people: [] };
      const here = members.filter((entry) => entry.space.id === id);
      const shown = memberRowsShown(permissionsOf.get(id));
      return {
        id,
        open: false,
        member_count: here.length,
        people: here
          .filter(
            (entry) => shown === "all" || (shown === "explicit" && entry.source === "explicit"),
          )
          .map((entry) => ({ id: entry.userId, name: entry.name ?? entry.email ?? "" }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    }),
  };
}

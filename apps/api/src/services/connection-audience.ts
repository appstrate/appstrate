// SPDX-License-Identifier: Apache-2.0

/**
 * Who a connection reaches: the people of each team space its owner may share it into or already
 * shares it into, so the owner sees the people a share hands their account to, not only the
 * spaces. The owner alone reads it; the people are disclosed exactly as `GET /api/spaces/{id}/members`
 * would disclose them to the owner, and every other person is counted under an opaque id.
 */

import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationConnections as c, organizationMembers, spaces } from "@appstrate/db/schema";
import { forbidden, notFound } from "../lib/errors.ts";
import { allTeamSpaceIds, connectionActions } from "./connection-reach.ts";
import { shareableSpaces, visibleTo, type EditInput } from "./connection-shares.ts";
import { loadConnectionShares } from "./integration-connections.ts";
import { listMembersOfSpaces } from "./space-members.ts";

/** One team space of the audience and the people who reach it, the owner excluded. */
interface AudienceSpace {
  id: string;
  /** Every member of the organization reaches it (`visibility = 'open'`). */
  open: boolean;
  /** A person's user id when the owner may see them, else an opaque id unique in this answer. */
  member_ids: string[];
}

/** A person the owner may see. */
interface AudiencePerson {
  id: string;
  name: string;
}

export interface ConnectionAudience {
  object: "connection_audience";
  spaces: AudienceSpace[];
  people: AudiencePerson[];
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
  if (spaceIds.length === 0) return { object: "connection_audience", spaces: [], people: [] };

  // What the members route would show the owner in each space: its explicit rows with
  // `space-members:read` there, the implicit ones with `members:read` on top.
  const permissionsOf = new Map(seen.map((space) => [space.id, space.permissions]));
  const discloses = (spaceId: string, explicit: boolean) => {
    const permissions = permissionsOf.get(spaceId);
    if (!permissions?.has("space-members:read")) return false;
    return explicit || permissions.has("members:read");
  };

  const [members, visibility] = await Promise.all([
    listMembersOfSpaces(
      row.orgId,
      spaceIds.map((spaceId) => ({ spaceId, includeImplicit: true })),
    ),
    db
      .select({ id: spaces.id, visibility: spaces.visibility })
      .from(spaces)
      .where(and(eq(spaces.orgId, row.orgId), inArray(spaces.id, spaceIds))),
  ]);

  const others = members.filter((entry) => entry.userId !== row.userId);
  const named = new Map<string, string>();
  for (const entry of others) {
    if (discloses(entry.space.id, entry.source === "explicit")) {
      named.set(entry.userId, entry.name ?? entry.email ?? "");
    }
  }
  // One opaque id per hidden person, so a person in two spaces is counted once.
  const hidden = new Map<string, string>();
  const idOf = (userId: string) => {
    if (named.has(userId)) return userId;
    let id = hidden.get(userId);
    if (!id) {
      id = `hidden_${hidden.size + 1}`;
      hidden.set(userId, id);
    }
    return id;
  };
  const open = new Set(
    visibility.filter((space) => space.visibility === "open").map((space) => space.id),
  );
  return {
    object: "connection_audience",
    spaces: spaceIds.map((id) => ({
      id,
      open: open.has(id),
      member_ids: others
        .filter((entry) => entry.space.id === id)
        .map((entry) => idOf(entry.userId)),
    })),
    people: [...named]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

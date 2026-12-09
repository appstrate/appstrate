// SPDX-License-Identifier: Apache-2.0

/**
 * The people a connection reaches under an access, from its audience (`GET …/audience`): the union
 * of the people of the team spaces the access reaches. Pure, so the share popover can say it for
 * the draft before it is saved.
 */

import type { components } from "../api/schema";
import type { TeamReachAccess } from "./reach-axes";

export type ConnectionAudience = components["schemas"]["ConnectionAudience"];
type Person = ConnectionAudience["people"][number];

/** Who an access hands the connection to, the owner excluded. */
export interface AudienceSummary {
  /** The people the owner may see, by name. */
  named: Person[];
  /** The people counted without a name. */
  hidden: number;
  total: number;
  /** A space open to the whole organization is reached: every member, present and future. */
  wholeOrg: boolean;
}

const reaches = (access: TeamReachAccess, spaceId: string) =>
  access.all_team_spaces || access.space_ids.includes(spaceId);

function summarize(audience: ConnectionAudience, ids: ReadonlySet<string>, wholeOrg: boolean) {
  const named = audience.people.filter((person) => ids.has(person.id));
  return { named, hidden: ids.size - named.length, total: ids.size, wholeOrg };
}

function reachedIds(audience: ConnectionAudience, access: TeamReachAccess): Set<string> {
  return new Set(
    audience.spaces
      .filter((space) => reaches(access, space.id))
      .flatMap((space) => space.member_ids),
  );
}

/** The people `access` reaches. */
export function reachedAudience(
  audience: ConnectionAudience,
  access: TeamReachAccess,
): AudienceSummary {
  const wholeOrg = audience.spaces.some((space) => space.open && reaches(access, space.id));
  return summarize(audience, reachedIds(audience, access), wholeOrg);
}

/**
 * The people `before` reaches and `after` does not: a person in a space left keeps the connection
 * through another space `after` still reaches.
 */
export function audienceLeaving(
  audience: ConnectionAudience,
  before: TeamReachAccess,
  after: TeamReachAccess,
): AudienceSummary {
  const kept = reachedIds(audience, after);
  const leaving = new Set([...reachedIds(audience, before)].filter((id) => !kept.has(id)));
  const wholeOrg =
    audience.spaces.some((space) => space.open && reaches(before, space.id)) &&
    !audience.spaces.some((space) => space.open && reaches(after, space.id));
  return summarize(audience, leaving, wholeOrg);
}

/** How many people reach one space, and whether it is open to the whole organization. */
export function spaceAudience(
  audience: ConnectionAudience,
  spaceId: string,
): { count: number; open: boolean } | null {
  const space = audience.spaces.find((entry) => entry.id === spaceId);
  return space ? { count: space.member_ids.length, open: space.open } : null;
}

// SPDX-License-Identifier: Apache-2.0

/**
 * The people a connection reaches under an access, from its audience (`GET …/audience`). Each space
 * gives its headcount and the people the owner may see there, and nothing ties a person of one
 * space to a person of another: a total over several spaces is exact when every person is named
 * or one space is reached, and otherwise an upper bound, said « jusqu'à N ». Pure, so the share
 * popover can say it for the draft before it is saved.
 */

import type { TFunction } from "i18next";
import type { components } from "../api/schema";
import type { TeamReachAccess } from "./reach-axes";

export type ConnectionAudience = components["schemas"]["ConnectionAudience"];
type AudienceSpace = ConnectionAudience["spaces"][number];
type Person = AudienceSpace["people"][number];

/** Who an access hands the connection to, the owner excluded. */
export interface AudienceSummary {
  /** The people the owner may see, by name. */
  named: Person[];
  /** How many people in all: exact, or an upper bound when `exact` is false. */
  total: number;
  exact: boolean;
  /** « Toute l'organisation »: the team axis, every team space present and future. */
  wholeOrg: boolean;
  /** A space open to every member is reached: the organization's future members too. */
  open: boolean;
}

const NOBODY: AudienceSummary = { named: [], total: 0, exact: true, wholeOrg: false, open: false };

const reaches = (access: TeamReachAccess, spaceId: string) =>
  access.all_team_spaces || access.space_ids.includes(spaceId);

/** The people `access` reaches. */
export function reachedAudience(
  audience: ConnectionAudience,
  access: TeamReachAccess,
): AudienceSummary {
  if (access.all_team_spaces) return { ...NOBODY, wholeOrg: true };
  const reached = audience.spaces.filter((space) => reaches(access, space.id));
  const named = [
    ...new Map(reached.flatMap((space) => space.people).map((p) => [p.id, p])).values(),
  ].sort((a, b) => a.name.localeCompare(b.name));
  // An open space holds every member: its headcount is everyone, whatever else is reached.
  const open = reached.filter((space) => space.open);
  if (open.length > 0) {
    const everyone = Math.max(...open.map((space) => space.member_count));
    return {
      named,
      total: Math.max(everyone, named.length),
      exact: true,
      wholeOrg: false,
      open: true,
    };
  }
  const hidden = reached.reduce((sum, space) => sum + space.member_count - space.people.length, 0);
  const exact = hidden === 0 || reached.length === 1;
  return { named, total: named.length + hidden, exact, wholeOrg: false, open: false };
}

/**
 * The people `before` reaches and `after` does not. A person named before and not after is gone
 * only when everyone `after` reaches is named: otherwise they may stay through another space.
 */
export function audienceLeaving(
  audience: ConnectionAudience,
  before: TeamReachAccess,
  after: TeamReachAccess,
): AudienceSummary {
  const had = reachedAudience(audience, before);
  const keeps = reachedAudience(audience, after);
  // Everyone stays where the axis or an open space keeps it.
  if (keeps.wholeOrg || keeps.open) return NOBODY;
  if (had.wholeOrg) return had;
  if (keeps.total === 0) return had;
  const kept = new Set(keeps.named.map((person) => person.id));
  const gone = had.named.filter((person) => !kept.has(person.id));
  const hadHidden = had.total - had.named.length;
  const allKeptNamed = keeps.total === keeps.named.length;
  const total = gone.length + hadHidden;
  return {
    named: allKeptNamed ? gone : [],
    total,
    exact: total === 0 || (hadHidden === 0 && allKeptNamed),
    wholeOrg: false,
    open: false,
  };
}

/** The trigger's words: the whole organization, a number of people, or `whenEmpty`. */
export function audienceCountText(
  t: TFunction,
  summary: AudienceSummary,
  whenEmpty: string,
): string {
  if (summary.wholeOrg) return t("integration.connection.audience.wholeOrg", { ns: "settings" });
  if (summary.total === 0) return whenEmpty;
  const count = summary.total;
  return summary.exact
    ? t("integration.connection.audience.people", { ns: "settings", count })
    : t("integration.connection.audience.peopleUpTo", { ns: "settings", count });
}

/**
 * The first `max` names, then how many others, as one list in `lng` (« Alice, Bob et 12 autres »);
 * `null` when no one is named.
 */
export function audienceNames(
  t: TFunction,
  lng: string,
  summary: AudienceSummary,
  max = 3,
): string | null {
  if (summary.named.length === 0) return null;
  const shown = summary.named.slice(0, max).map((person) => person.name);
  const others = summary.total - shown.length;
  const rest = summary.exact
    ? t("integration.connection.audience.others", { ns: "settings", count: others })
    : t("integration.connection.audience.othersUpTo", { ns: "settings", count: others });
  const items = others > 0 ? [...shown, rest] : shown;
  return new Intl.ListFormat(lng, { style: "long", type: "conjunction" }).format(items);
}

/** How many people a space's row names, and how many faces its stack shows: the same. */
export const ROW_NAMES = 2;

/** Whom one space holds besides the owner: exact, since nobody is counted twice in one space. */
export function spaceSummary(space: AudienceSpace): AudienceSummary {
  return {
    named: space.people,
    total: space.member_count,
    exact: true,
    wholeOrg: false,
    open: space.open,
  };
}

/**
 * One row's line in the picker: whom the space holds besides the owner today, named as far as the
 * owner may see them (« Alice, Bob et 2 autres »), else counted (« 3 autres membres »).
 */
export function spaceAudienceText(t: TFunction, lng: string, space: AudienceSpace): string {
  if (space.member_count === 0)
    return t("integration.connection.audience.spaceEmpty", { ns: "settings" });
  return (
    audienceNames(t, lng, spaceSummary(space), ROW_NAMES) ??
    t("integration.connection.audience.spaceMembers", { ns: "settings", count: space.member_count })
  );
}

/** What a narrowing confirmation adds: who loses the connection, named when that is certain. */
export function audienceLeavingText(
  t: TFunction,
  lng: string,
  leaving: AudienceSummary,
): string | null {
  if (leaving.wholeOrg)
    return t("integration.connection.audience.leavingWholeOrg", { ns: "settings" });
  if (leaving.total === 0) return null;
  const count = leaving.total;
  if (!leaving.exact)
    return t("integration.connection.audience.leavingUpTo", { ns: "settings", count });
  const names = audienceNames(t, lng, leaving);
  return names
    ? t("integration.connection.audience.leavingNamed", { ns: "settings", count, names })
    : t("integration.connection.audience.leaving", { ns: "settings", count });
}

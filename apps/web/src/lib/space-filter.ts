// SPDX-License-Identifier: Apache-2.0

/**
 * The space filter of the studio lists in « Tous les espaces »: every space until the reader
 * narrows to the team spaces or to a pick of spaces. Pure, so the URL rule and the row rule are
 * tested without a router.
 */

/** What narrows the run list, which pages server side: the team kind or the picked ids, never both. */
export interface RunSpaceScope {
  /** Sent as `space_kind`. */
  spaceKind?: typeof TEAM_PRESET;
  spaceIds?: string[];
}

/** The `space` URL parameter of the studio lists. */
export const SPACE_PARAM = "space";

interface FilterableSpace {
  id: string;
  personal: boolean;
}

/**
 * The value of the « Espaces d'équipe » preset, in the filter and in the URL: one tick that stands
 * for every team space.
 */
export const TEAM_PRESET = "team";

interface SpaceFilterState {
  /** Whether the reader is offered the choice: at least two spaces admit the list. */
  offered: boolean;
  /** Whether the team preset exists: spaces of both kinds admit the list. */
  preset: boolean;
  /** The values the dropdown holds: the preset alone, the picked spaces, or none for every space. */
  ticked: string[];
  /** What narrows the client-side lists: the team spaces, the picked ones, `undefined` for every space. */
  spaceIds: string[] | undefined;
  runs: RunSpaceScope;
}

/**
 * `raw` is the `space` URL parameter, user input: absent is every space, `team` is the preset, a
 * comma-separated list is those spaces. Ids of spaces that do not admit the list are dropped, and a
 * list left empty reads as absent.
 */
export function resolveSpaceFilter(
  raw: string | null,
  spaces: readonly FilterableSpace[],
): SpaceFilterState {
  const offered = spaces.length >= 2;
  const team = spaces.filter((space) => !space.personal).map((space) => space.id);
  const preset = team.length > 0 && spaces.some((space) => space.personal);
  if (preset && raw === TEAM_PRESET) {
    const ticked = [TEAM_PRESET];
    return { offered, preset, ticked, spaceIds: team, runs: { spaceKind: TEAM_PRESET } };
  }

  const admitted = new Set(spaces.map((space) => space.id));
  const picked =
    offered && raw ? [...new Set(raw.split(","))].filter((id) => admitted.has(id)) : [];
  if (picked.length === 0) return { offered, preset, ticked: [], spaceIds: undefined, runs: {} };
  return { offered, preset, ticked: picked, spaceIds: picked, runs: { spaceIds: picked } };
}

/**
 * The `space` parameter after the reader changed the ticks (`ticked`: the values the dropdown
 * now holds). The preset, ticked, wins over any space (it is offered alone while it is ticked);
 * else the ticked spaces are the pick. `null`, none left, removes the parameter: every space.
 */
export function nextSpaceParam(ticked: readonly string[]): string | null {
  if (ticked.includes(TEAM_PRESET)) return TEAM_PRESET;
  return ticked.length > 0 ? ticked.join(",") : null;
}

/** Whether a row stays: always when not narrowing; else when one of its spaces is listed. */
export function inSpaces(
  rowSpaceIds: readonly string[] | undefined,
  spaceIds: readonly string[] | undefined,
): boolean {
  if (!spaceIds) return true;
  return !!rowSpaceIds?.some((id) => spaceIds.includes(id));
}

/** The URL with the `space` parameter set to `value` (see {@link nextSpaceParam}), or removed when `null`. */
export function withSpaceChoice(prev: URLSearchParams, value: string | null): URLSearchParams {
  const next = new URLSearchParams(prev);
  if (value === null) next.delete(SPACE_PARAM);
  else next.set(SPACE_PARAM, value);
  return next;
}

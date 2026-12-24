// SPDX-License-Identifier: Apache-2.0

import { useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import type { FilterSpec } from "../components/list-toolbar";
import { SpaceTile } from "../components/space-name";
import type { SpaceList } from "../lib/space-lists";
import { spaceLabel } from "../lib/space-label";
import {
  inSpaces,
  nextSpaceParam,
  resolveSpaceFilter,
  SPACE_PARAM,
  TEAM_PRESET,
  withSpaceChoice,
} from "../lib/space-filter";
import { useAdmittingSpaces } from "./use-spans-spaces";

/**
 * The space filter of a studio list in « Tous les espaces »: one dropdown holding the « Espaces
 * d'équipe » preset and, while it is not ticked, each space to pick. `filter` is null where nothing
 * is offered (see `resolveSpaceFilter`); `spaceIds` and `runs` say what narrows. The choice is
 * pushed to history like the other filters, and cleared by a page's `reset` (list the `space` key
 * there).
 */
export function useSpaceFilter(list: SpaceList, spanning: boolean) {
  const { t } = useTranslation("common");
  const [params, setParams] = useSearchParams();
  const admitting = useAdmittingSpaces(list);
  const state = resolveSpaceFilter(
    spanning ? params.get(SPACE_PARAM) : null,
    spanning ? admitting : [],
  );

  const filter: FilterSpec | null = state.offered
    ? {
        id: SPACE_PARAM,
        label: t("spaceFilter.label"),
        options: [
          ...(state.preset ? [{ value: TEAM_PRESET, label: t("spaceFilter.team") }] : []),
          // A preset and individual spaces do not mix: the spaces appear once it is unticked.
          ...(state.ticked.includes(TEAM_PRESET)
            ? []
            : admitting.map((space) => ({
                value: space.id,
                label: spaceLabel(space, t),
                icon: <SpaceTile space={space} />,
              }))),
        ],
        values: state.ticked,
        onChange: (ticked) => setParams((prev) => withSpaceChoice(prev, nextSpaceParam(ticked))),
      }
    : null;

  /** Keeps the rows in the narrowed spaces (`spaceIdsOf`: the spaces a row sits in). */
  const narrow = <T,>(
    rows: readonly T[],
    spaceIdsOf: (row: T) => readonly string[] | undefined,
  ): T[] => rows.filter((row) => inSpaces(spaceIdsOf(row), state.spaceIds));

  return { filter, spaceIds: state.spaceIds, runs: state.runs, narrow };
}

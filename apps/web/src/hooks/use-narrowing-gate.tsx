// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ReachNarrowingConfirm } from "../components/reach-narrowing-confirm";
import type { SubjectAccess } from "../lib/reach-axes";
import { narrows, reachNarrowing, type ReachNarrowing } from "../lib/reach-narrowing";
import { spaceLabel } from "../lib/space-label";

type TeamSpace = Parameters<typeof spaceLabel>[0] & { id: string };

/**
 * « Confirm, then save » for every reach editor: `request(next)` saves at once unless `next` takes
 * reach away from `current`, in which case `confirm` asks first. `teamSpaces`: the team spaces the
 * reader sees, the subject's home excluded.
 */
export function useNarrowingGate<A extends SubjectAccess>(
  current: SubjectAccess,
  teamSpaces: readonly TeamSpace[],
  save: (next: A) => void,
  {
    consequence,
    noteOf,
    pending,
  }: { consequence: string; noteOf?: (next: A) => string | null; pending?: boolean },
) {
  const { t } = useTranslation("settings");
  // Kept once closed, so the fading dialog keeps its wording.
  const [asked, setAsked] = useState<{ next: A; narrowing: ReachNarrowing; open: boolean } | null>(
    null,
  );
  const request = (next: A) => {
    const narrowing = reachNarrowing(
      current,
      next,
      teamSpaces.map((space) => space.id),
    );
    if (narrows(narrowing)) setAsked({ next, narrowing, open: true });
    else save(next);
  };
  const close = () => setAsked((prev) => prev && { ...prev, open: false });
  const confirm = asked && (
    <ReachNarrowingConfirm
      open={asked.open}
      narrowing={asked.narrowing}
      consequence={consequence}
      note={noteOf?.(asked.next) ?? undefined}
      spaceName={(spaceId) => {
        const space = teamSpaces.find((entry) => entry.id === spaceId);
        return space ? spaceLabel(space, t) : spaceId;
      }}
      onConfirm={() => {
        close();
        save(asked.next);
      }}
      onCancel={close}
      pending={pending}
    />
  );
  return { request, confirm };
}

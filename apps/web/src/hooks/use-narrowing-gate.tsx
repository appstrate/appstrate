// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ReachNarrowingConfirm } from "../components/reach-narrowing-confirm";
import type { SubjectAccess } from "../lib/reach-axes";
import { narrows, reachNarrowing, type ReachNarrowing } from "../lib/reach-narrowing";
import { errorMessage } from "../lib/mutation-error";
import { spaceLabel } from "../lib/space-label";
import type { TeamSpace } from "../lib/team-space";

/** What a save's refusal says, in the reader's language; `null` when the save went through. */
export async function refusalOf<A>(
  save: (next: A) => Promise<unknown> | void,
  next: A,
): Promise<string | null> {
  try {
    await save(next);
    return null;
  } catch (err) {
    return errorMessage(err);
  }
}

/**
 * « Confirm, then save » for every reach editor: `request(next)` saves at once unless `next` takes
 * reach away from `current`, in which case `confirm` asks first. `teamSpaces`: the team spaces the
 * reader sees, the subject's home excluded. It owns the save's lifecycle: a `save` that rejects
 * leaves its sentence in `error` until `reset()` (the editor calls it when the draft changes).
 */
export function useNarrowingGate<A extends SubjectAccess>(
  current: SubjectAccess,
  teamSpaces: readonly TeamSpace[],
  save: (next: A) => Promise<unknown> | void,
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
  const [error, setError] = useState<string | null>(null);
  const run = async (next: A) => {
    setError(null);
    setError(await refusalOf(save, next));
  };
  const request = (next: A) => {
    const narrowing = reachNarrowing(
      current,
      next,
      teamSpaces.map((space) => space.id),
    );
    if (narrows(narrowing)) setAsked({ next, narrowing, open: true });
    else void run(next);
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
        void run(asked.next);
      }}
      onCancel={close}
      pending={pending}
    />
  );
  return { request, confirm, error, reset: () => setError(null) };
}

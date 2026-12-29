// SPDX-License-Identifier: Apache-2.0

import { CornerUpLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import { ActivityId, ActivityLabel, ActivityLine } from "@appstrate/ui/transcript/activity-line";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { describePreviousTurn } from "../../lib/run-turns";

const OPENING_CLASS = "text-primary flex min-w-0 items-center gap-1.5 hover:underline";

/**
 * The run `run` continues, whose exchange its agent was given: what opens it (`onOpen`, else a link
 * where its page opens), else the words alone.
 */
export function PreviousRunLine({
  run,
  onOpen,
}: {
  run: EnrichedRun;
  onOpen?: ((run: RelatedRun) => void) | undefined;
}) {
  const { t } = useTranslation("agents");
  const runPage = useRunPageLink();
  const turn = describePreviousTurn(run, t);
  if (!turn) return null;
  const { words, previous } = turn;
  const href = previous && runPage(previous);
  const line = (
    <>
      <ActivityLabel>{words}</ActivityLabel>
      {run.previous_response_id && <ActivityId>{run.previous_response_id}</ActivityId>}
    </>
  );
  return (
    <ActivityLine lead={<CornerUpLeft aria-hidden />}>
      {previous && onOpen ? (
        <button type="button" onClick={() => onOpen(previous)} className={OPENING_CLASS}>
          {line}
        </button>
      ) : href ? (
        <Link to={href} state={{ runNumber: previous.runNumber }} className={OPENING_CLASS}>
          {line}
        </Link>
      ) : (
        line
      )}
    </ActivityLine>
  );
}

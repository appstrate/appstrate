// SPDX-License-Identifier: Apache-2.0

import { ArrowLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { useRunPageLink } from "../hooks/use-run-page-href";
import { shownRunNumber } from "../lib/run-title";
import { describePreviousTurn, type RunTurn } from "../lib/run-turns";
import { RunLine } from "./run-line";

/**
 * The run another one continues, in the head of its page and wherever runs are listed: a link to it,
 * or words alone when there is none to open.
 */
export function PreviousTurnLine({
  run,
  name,
  compact = false,
}: {
  run: RunTurn;
  /** In a list, the listed run (`runReference`): its link is raised over the row's. */
  name?: string;
  /** Its icon alone in a container under 32rem, as the status badge beside it. */
  compact?: boolean;
}) {
  const { t } = useTranslation("agents");
  const runHref = useRunPageLink();
  const turn = describePreviousTurn(run, t);
  if (!turn) return null;
  const { words, previous } = turn;
  const href = previous ? runHref(previous) : undefined;
  return (
    <RunLine
      href={href}
      runNumber={previous && shownRunNumber(previous)}
      icon={ArrowLeft}
      label={words}
      subject={name}
      compact={compact}
      className={cn(
        href &&
          name &&
          "focus-visible:outline-ring relative z-10 -my-1 rounded-sm py-1 hover:underline focus-visible:outline-2",
        href && compact && "@max-lg:-mx-1.5 @max-lg:px-1.5",
      )}
    />
  );
}

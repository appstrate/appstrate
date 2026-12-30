// SPDX-License-Identifier: Apache-2.0

import { CornerUpLeft, LinkBroken } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { cn } from "@appstrate/ui/cn";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import type { TreeRun } from "../hooks/use-run-tree";
import { useRunPageLink } from "../hooks/use-run-page-href";
import { describePreviousTurn } from "../lib/run-turns";

const MARK_CLASS =
  "text-muted-foreground flex h-5 items-center gap-1 text-xs whitespace-nowrap tabular-nums";

/**
 * On a run's line, the run it continues: a link to its page where one opens. Its icon and its number
 * until its container reaches 28rem, the words then being its name and its tooltip. A message to the
 * assistant has none: its line leads to its conversation.
 */
export function PreviousRunMark({
  run,
}: {
  run: Pick<
    TreeRun,
    "previous_response_id" | "previous_run" | "conversation_id" | "message_session_id"
  >;
}) {
  const { t } = useTranslation("agents");
  const runPage = useRunPageLink();
  const turn = run.message_session_id ? null : describePreviousTurn(run, t);
  if (!turn) return null;
  const { words, number, previous, deleted } = turn;
  const href = previous && runPage(previous);
  const Icon = deleted ? LinkBroken : CornerUpLeft;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          href ? (
            <Link
              to={href}
              state={{ runNumber: previous.runNumber }}
              // A thumb's height on touch.
              className={cn(
                MARK_CLASS,
                "hover:text-foreground focus-visible:outline-ring desktop-pointer:after:hidden relative rounded-sm after:absolute after:-inset-x-1 after:-inset-y-2.5 hover:underline focus-visible:outline-2",
              )}
            />
          ) : (
            <span className={MARK_CLASS} />
          )
        }
      >
        <Icon size={12} className="shrink-0" aria-hidden />
        {number && (
          <span className="@md:hidden" aria-hidden>
            #{number}
          </span>
        )}
        <span className="@max-md:sr-only">{words}</span>
      </TooltipTrigger>
      <TooltipContent>{words}</TooltipContent>
    </Tooltip>
  );
}

// SPDX-License-Identifier: Apache-2.0

import { ArrowRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useNextTurns } from "../../hooks/use-next-turns";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { shownRunNumber } from "../../lib/run-title";
import { RunLine } from "../run-line";

/** The runs that continue one, a link each, in the head of its page. */
export function NextTurnLinks({ run }: { run: EnrichedRun }) {
  const { t } = useTranslation("agents");
  const runHref = useRunPageLink();
  const { turns, total = 0 } = useNextTurns(run);
  return (
    <>
      {turns.map((turn) => {
        const number = shownRunNumber(turn);
        return (
          <RunLine
            key={turn.id}
            href={runHref(turn)}
            runNumber={number}
            icon={ArrowRight}
            label={number ? t("runs.continuedBy", { number }) : t("runs.continuedByOther")}
          />
        );
      })}
      {total > turns.length && turns.length > 0 && (
        <span className="text-muted-foreground text-xs">
          {t("runs.continuedByMore", { count: total - turns.length })}
        </span>
      )}
    </>
  );
}

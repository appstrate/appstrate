// SPDX-License-Identifier: Apache-2.0

import { Trans, useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import type { ExternalToolFacts } from "@appstrate/ui/transcript/external-tool-block";
import type { ClientResultItem, ToolCallItem } from "@appstrate/ui/transcript/rows";
import { useRunPageLink } from "../../hooks/use-run-page-href";

type LinkedRun = Pick<RelatedRun, "id" | "runNumber" | "packageId" | "spaceId">;

/**
 * What the transcript of `run` says of an external tool's call or result: whose tool it is, and the
 * run its other half is in. `following`: the runs that continue it, as far as they are read, and how
 * many there are, `undefined` until that is known.
 */
export function useExternalToolFacts(
  run: Pick<EnrichedRun, "api_key_name" | "previous_response_id" | "previous_run">,
  following: {
    turns: readonly (LinkedRun & Pick<EnrichedRun, "client_tools">)[];
    total: number | undefined;
  },
): (item: ToolCallItem | ClientResultItem) => ExternalToolFacts {
  const { t } = useTranslation("agents");
  const runHref = useRunPageLink();
  const { turns, total } = following;
  // A run launched from anywhere else goes on without the result.
  const receiver = turns.find((turn) => turn.client_tools !== null);
  const caller = run.api_key_name ?? t("run.triggerType.api");

  // Its number is always told: only a saved agent is given external tools.
  const inRun = (key: string, linked: LinkedRun) => {
    const href = runHref(linked);
    const number = linked.runNumber;
    return (
      <Trans
        t={t}
        i18nKey={key}
        values={{ number, caller }}
        components={{
          run: href ? (
            <Link
              to={href}
              state={{ runNumber: number }}
              className="hover:text-foreground underline"
            />
          ) : (
            <span />
          ),
        }}
      />
    );
  };

  return (item) => {
    if (item.kind === "client_result") {
      return {
        // The event of its deletion leaves the page's run naming it.
        note:
          run.previous_response_id && run.previous_run
            ? inRun("run.externalTool.calledIn", run.previous_run)
            : t("run.externalTool.providedBy", { caller }),
      };
    }
    if (item.state !== "handed_over") return {};
    if (receiver) return { note: inRun("run.externalTool.receivedIn", receiver) };
    // Not read yet, or one of the runs left out of the list may hold it: nothing is claimed.
    if (total !== turns.length) return {};
    return { awaited: true, note: t("run.externalTool.awaitedFrom", { caller }) };
  };
}

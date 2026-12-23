// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { MetaBadge } from "./status-badge";

/**
 * Where a run came from, when that is not an ordinary agent run: inline, its
 * agent deleted, or run remotely — each explains an action the run lacks.
 */
export function RunProvenanceBadges({
  run,
  compact = false,
}: {
  run: Pick<EnrichedRun, "package_ephemeral" | "packageId" | "runOrigin">;
  /** « Inline » is drawn only once its container reaches 20rem: a run without a number already says it. */
  compact?: boolean;
}) {
  const { t } = useTranslation(["agents"]);
  return (
    <>
      {run.package_ephemeral === true && (
        <MetaBadge
          label={t("runs.inlineBadge")}
          className={compact ? "@max-xs:sr-only" : undefined}
        />
      )}
      {/* `packageId == null` on a non-inline run: the source agent was deleted
          (FK SET NULL); the run survives, its agent page does not. */}
      {run.packageId == null && run.package_ephemeral !== true && (
        <MetaBadge label={t("runs.deletedAgentBadge")} title={t("runs.deletedAgentTitle")} italic />
      )}
      {run.runOrigin === "remote" && (
        <MetaBadge label={t("runs.remoteBadge")} title={t("runs.remoteBadgeTitle")} />
      )}
    </>
  );
}

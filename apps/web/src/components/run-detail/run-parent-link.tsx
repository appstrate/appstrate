// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { CornerLeftUp } from "lucide-react";
import type { EnrichedRun, OriginRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { useRunOfOrg } from "../../hooks/use-run-of-org";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { isQueryInFlight } from "../../lib/query-state";
import { runReference } from "../../lib/run-title";
import { SkeletonLine } from "../skeleton-line";

/**
 * The run that launched this root by calling the MCP server, linked when its page opens for the
 * reader. The run's row names it, unless it is in another space: the organization's route does.
 */
export function RunOriginLink({ run }: { run: EnrichedRun }) {
  const query = useRunOfOrg(run.origin_run ? null : (run.origin_run_id ?? null), run.spaceId);
  const parent = run.origin_run ?? query.data;
  if (parent) return <RunParentLink parent={parent} spaceId={run.spaceId} />;
  return isQueryInFlight(query) ? <SkeletonLine className="w-52 max-w-full text-xs" /> : null;
}

/** The way back to the run that launched one of `spaceId`. */
export function RunParentLink({
  parent,
  spaceId,
  className,
}: {
  parent: OriginRun;
  spaceId: string;
  className?: string;
}) {
  const { t } = useTranslation("agents");
  const href = useRunPageHref(parent);
  const agentName = useRunAgentName({ spanning: parent.spaceId !== spaceId });
  if (!href) return null;
  const label = t("runs.parentRun", { run: runReference(agentName(parent), parent) });
  return (
    <Link
      to={href}
      state={{ runNumber: parent.runNumber }}
      title={label}
      className={cn(
        "text-muted-foreground hover:text-foreground inline-flex max-w-full min-w-0 items-center gap-1 text-xs",
        className,
      )}
    >
      <CornerLeftUp size={12} className="shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
    </Link>
  );
}

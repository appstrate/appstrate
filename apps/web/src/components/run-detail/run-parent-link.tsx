// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { CornerLeftUp } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { $api, type components } from "../../api/client";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { runKeys } from "../../lib/query-keys";
import { isQueryInFlight } from "../../lib/query-state";
import { SkeletonLine } from "../skeleton-line";

type Run = components["schemas"]["Run"];

/**
 * The run that launched this one (`origin_run_id`, what the parent's `RunChildrenCard` lists),
 * linked when its page opens for the reader.
 */
export function RunParentLink({ run }: { run: EnrichedRun }) {
  const orgId = useCurrentOrgId();
  const qc = useQueryClient();
  const parentId = run.origin_run_id;
  // The organization's route: a run launched through the MCP server may be in another space.
  const query = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs/{id}",
    { params: { path: { orgId: orgId ?? "", id: parentId ?? "" } } },
    {
      enabled: !!orgId && !!parentId,
      // Its number and address never change: read once, or taken from its page just left.
      staleTime: Infinity,
      initialData: () =>
        parentId ? qc.getQueryData<Run>(runKeys.detail(orgId, run.spaceId, parentId)) : undefined,
    },
  );
  if (isQueryInFlight(query)) return <SkeletonLine className="w-52 max-w-full text-xs" />;
  if (!query.data) return null;
  return <ParentLink parent={query.data} elsewhere={query.data.spaceId !== run.spaceId} />;
}

function ParentLink({
  parent,
  elsewhere,
}: {
  parent: Run;
  /** It ran in another space than the run it launched. */
  elsewhere: boolean;
}) {
  const { t } = useTranslation("agents");
  const href = useRunPageHref(parent);
  const agentName = useRunAgentName({ spanning: elsewhere });
  if (!href) return null;
  const label = t("runs.parentRun", { agent: agentName(parent), number: parent.runNumber });
  return (
    <Link
      to={href}
      state={{ runNumber: parent.runNumber }}
      title={label}
      className="text-muted-foreground hover:text-foreground inline-flex max-w-full min-w-0 items-center gap-1 text-xs"
    >
      <CornerLeftUp size={12} className="shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
    </Link>
  );
}

// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { $api } from "../../api/client";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { formatNumber } from "../../lib/format-number";
import { isQueryInFlight } from "../../lib/query-state";
import { DetailSectionCard } from "../detail-section-card";
import { ErrorState } from "../page-states";
import { SkeletonBadge, SkeletonLine } from "../skeleton-line";
import { SpaceNameOf } from "../space-name";
import { RunStatusBadge } from "../status-badge";

/** The route's largest page. */
const CHILD_RUNS_LIMIT = 100;

const CHILD_RUN_FIELDS = [
  "id",
  "packageId",
  "spaceId",
  "status",
  "runNumber",
  "agent_name",
  "package_ephemeral",
] as const satisfies readonly (keyof EnrichedRun)[];

type ChildRun = Pick<EnrichedRun, (typeof CHILD_RUN_FIELDS)[number]>;

const ROW_CLASS = "flex min-h-11 items-center gap-3 px-4 py-2 text-sm";

/**
 * The runs this run launched (`origin_run_id`): its child runs and those its calls to the MCP
 * server launched, which may run in another space, hence the organization's list. The realtime
 * stream refreshes it (`use-global-run-sync`).
 */
export function RunChildrenCard({
  run,
  launched,
  className,
}: {
  run: EnrichedRun;
  /** The launches the run's transcript records: none, no read; `null`, it cannot say. */
  launched: number | null;
  className?: string;
}) {
  const { t } = useTranslation("agents");
  const orgId = useCurrentOrgId();
  const query = $api.useQuery(
    "get",
    "/api/orgs/{orgId}/runs",
    {
      params: {
        path: { orgId: orgId ?? "" },
        query: {
          origin_run_id: run.id,
          limit: CHILD_RUNS_LIMIT,
          fields: CHILD_RUN_FIELDS.join(","),
        },
      },
    },
    { enabled: !!orgId && launched !== 0 },
  );
  // The list schema types a row as optional-keyed; every field `ChildRun` holds is asked for.
  const children = (query.data?.data ?? []) as ChildRun[];
  const total = query.data?.total ?? 0;
  const agentName = useRunAgentName({
    spanning: children.some((child) => child.spaceId !== run.spaceId),
    enabled: children.length > 0,
  });

  const failed = !query.data && !!query.error;
  const waiting = isQueryInFlight(query) ? Math.min(launched ?? 0, CHILD_RUNS_LIMIT) : 0;
  if (!failed && waiting === 0 && children.length === 0) return null;
  return (
    <DetailSectionCard
      title={t("run.childRuns")}
      icon={GitBranch}
      className={className}
      bodyClassName="p-0"
    >
      {failed ? (
        <ErrorState error={query.error} compact />
      ) : (
        <ul className="divide-y">
          {Array.from({ length: waiting }, (_, i) => (
            <li key={i} className={ROW_CLASS}>
              <SkeletonLine className="w-40 max-w-1/2" />
              <SkeletonBadge className="ml-auto w-20" />
            </li>
          ))}
          {children.map((child) => (
            <ChildRunRow
              key={child.id}
              child={child}
              agentName={agentName(child)}
              elsewhere={child.spaceId !== run.spaceId}
            />
          ))}
        </ul>
      )}
      {total > children.length && (
        <p className="text-muted-foreground border-t px-4 py-2 text-xs">
          {t("run.childRunsTruncated", {
            shown: formatNumber(children.length),
            total: formatNumber(total),
          })}
        </p>
      )}
    </DetailSectionCard>
  );
}

function ChildRunRow({
  child,
  agentName,
  elsewhere,
}: {
  child: ChildRun;
  agentName: string;
  /** It runs in another space than the run that launched it: the row names it. */
  elsewhere: boolean;
}) {
  const { t } = useTranslation("agents");
  const href = useRunPageHref(child);
  const content = (
    <>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate" title={agentName}>
            {agentName}
          </span>
          {child.runNumber != null && (
            <span className="text-muted-foreground shrink-0">
              {t("run.breadcrumb", { number: child.runNumber })}
            </span>
          )}
        </span>
        {elsewhere && (
          <SpaceNameOf spaceId={child.spaceId} className="text-muted-foreground text-xs" />
        )}
      </span>
      <RunStatusBadge status={child.status} />
    </>
  );
  return (
    <li>
      {href ? (
        <Link
          to={href}
          state={{ runNumber: child.runNumber }}
          className={cn(
            ROW_CLASS,
            "hover:bg-muted/50 focus-visible:ring-ring transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset",
          )}
        >
          {content}
        </Link>
      ) : (
        <div className={ROW_CLASS}>{content}</div>
      )}
    </li>
  );
}

// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { $api } from "../../api/client";
import { useOrgScope } from "../../hooks/use-org-scope";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { DetailSectionCard } from "../detail-section-card";
import { RunStatusBadge } from "../status-badge";

/** How many runs the card lists: a tree holds at most 10 living, the rest have ended. */
const CHILD_RUNS_LIMIT = 100;

/** The fields a row reads, asked by `?fields=`. */
const CHILD_RUN_FIELDS = "id,packageId,spaceId,status,runNumber,agent_name";

interface ChildRun {
  id: string;
  packageId?: string | null;
  spaceId?: string;
  status?: string;
  runNumber?: number | null;
  agent_name?: string | null;
}

/**
 * The runs this run launched (`origin_run_id`), each with its agent and status, linked to its page.
 * They run in this run's space. The organization's realtime stream refreshes the list on each of
 * their status changes (`["get", "/api/runs"]`, `use-global-run-sync`). Nothing shows for a run
 * that launched none.
 */
export function RunChildrenCard({ run }: { run: EnrichedRun }) {
  const { t } = useTranslation("agents");
  const scope = useOrgScope(run.spaceId);
  const { data } = $api.useQuery(
    "get",
    "/api/runs",
    {
      params: {
        header: scope.header,
        query: { origin_run_id: run.id, limit: CHILD_RUNS_LIMIT, fields: CHILD_RUN_FIELDS },
      },
    },
    { enabled: scope.enabled },
  );
  const children = data?.data ?? [];
  if (children.length === 0) return null;
  return (
    <DetailSectionCard
      title={t("run.childRuns")}
      icon={GitBranch}
      className="lg:col-span-2"
      bodyClassName="p-0"
    >
      <ul className="divide-y">
        {children.map((child) => (
          <ChildRunRow key={child.id} child={child} spaceId={run.spaceId} />
        ))}
      </ul>
    </DetailSectionCard>
  );
}

function ChildRunRow({ child, spaceId }: { child: ChildRun; spaceId: string }) {
  const { t } = useTranslation("agents");
  const href = useRunPageHref({
    id: child.id,
    packageId: child.packageId ?? null,
    spaceId: child.spaceId ?? spaceId,
  });
  const label = t("run.breadcrumb", { number: child.runNumber });
  const agent = child.agent_name ?? child.packageId ?? child.id;
  return (
    <li className="flex min-h-11 items-center gap-3 px-4 py-2 text-sm">
      <RunStatusBadge status={child.status ?? "pending"} />
      <span className="min-w-0 flex-1 truncate">{agent}</span>
      {href ? (
        <Link to={href} className="text-primary shrink-0 hover:underline">
          {label}
        </Link>
      ) : (
        <span className="text-muted-foreground shrink-0">{label}</span>
      )}
    </li>
  );
}

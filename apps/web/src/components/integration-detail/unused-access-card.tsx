// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { KeyRound } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import type { UnusedAccess } from "../../hooks/use-integration-usage";
import { useAgentIdentities, type RunAgentIdentity } from "../../hooks/use-run-agent-identity";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { formatDateField } from "../../lib/format-date";
import { formatNumber } from "../../lib/format-number";
import { DetailSectionCard } from "../detail-section-card";
import { PackageIcon } from "../package-icon";
import { SpaceNameOf } from "../space-name";

type AgentRow = UnusedAccess["agents_without_call"][number] & { tools?: string[] };

const FOLDED_ROWS = 5;

/**
 * The access agents hold on the integration and no recorded call used. An agent is judged in each
 * space on the calls made there alone: a member running it from their personal space is counted in
 * that one, so every sentence names the space it speaks of and none says the access serves nobody.
 * Nothing to say, or nothing recorded yet, draws nothing.
 */
export function UnusedAccessCard({ access }: { access: UnusedAccess }) {
  const { t } = useTranslation("settings");
  const spanning = useSpansSpaces();
  const { agents_without_call: agents, agents_with_unused_tools: tools } = access;
  if (!access.calls_recorded_since || agents.length + tools.length === 0) return null;
  return (
    <DetailSectionCard
      title={t("integration.usage.unused.title", {
        date: formatDateField(access.calls_recorded_since, "date"),
      })}
      icon={KeyRound}
      bodyClassName="divide-y p-0"
    >
      {agents.length > 0 && (
        <UnusedList
          title={t(
            spanning
              ? "integration.usage.unused.agentsAcross"
              : "integration.usage.unused.agentsHere",
          )}
          rows={agents}
        />
      )}
      {tools.length > 0 && (
        <UnusedList
          title={t(
            spanning
              ? "integration.usage.unused.toolsAcross"
              : "integration.usage.unused.toolsHere",
          )}
          rows={tools}
        />
      )}
      <div className="text-muted-foreground flex flex-col gap-1 px-4 py-3 text-xs">
        {access.unattributed_calls > 0 && (
          <p>
            {t("integration.usage.unused.unattributed", {
              count: access.unattributed_calls,
              value: formatNumber(access.unattributed_calls),
            })}
          </p>
        )}
        <p>{t("integration.usage.unused.elsewhere")}</p>
      </div>
    </DetailSectionCard>
  );
}

function UnusedList({ title, rows }: { title: string; rows: readonly AgentRow[] }) {
  const { t } = useTranslation("settings");
  const identities = useAgentIdentities(useSpansSpaces());
  const [unfolded, setUnfolded] = useState(false);
  const shown = unfolded ? rows : rows.slice(0, FOLDED_ROWS);
  const folded = rows.length - shown.length;
  return (
    <section className="flex flex-col gap-2 p-4">
      <h3 className="text-muted-foreground text-xs font-medium">{title}</h3>
      <ul className="flex flex-col gap-2">
        {shown.map((row) => (
          <UnusedRow
            key={`${row.spaceId} ${row.agent_package_id}`}
            row={row}
            identity={identities.get(row.agent_package_id)}
          />
        ))}
      </ul>
      {folded > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-3 self-start"
          onClick={() => setUnfolded(true)}
        >
          {t("integration.usage.unused.more", { count: folded, value: formatNumber(folded) })}
        </Button>
      )}
    </section>
  );
}

function UnusedRow({ row, identity }: { row: AgentRow; identity?: RunAgentIdentity }) {
  const { t } = useTranslation("settings");
  const spanning = useSpansSpaces();
  const page = usePackagePagePath()("agent", row.agent_package_id, row.spaceId);
  return (
    <li className="flex min-w-0 gap-2 text-sm">
      <PackageIcon
        type="agent"
        id={row.agent_package_id}
        name={row.name}
        icon={identity?.icon}
        color={identity?.color}
        size="xs"
        className="mt-0.5"
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          {page ? (
            <Link to={page} className="truncate font-medium hover:underline" title={row.name}>
              {row.name}
            </Link>
          ) : (
            <span className="truncate font-medium" title={row.name}>
              {row.name}
            </span>
          )}
          {spanning && <SpaceNameOf spaceId={row.spaceId} className="text-muted-foreground" />}
        </span>
        {/* An agent published yesterday has not been idle since the date in the title. */}
        {row.version_created_at && (
          <span className="text-muted-foreground text-xs">
            {t("integration.usage.unused.version", {
              date: formatDateField(row.version_created_at, "date"),
            })}
          </span>
        )}
        {row.tools && (
          <span className="text-muted-foreground font-mono text-xs break-words">
            {row.tools.join(", ")}
          </span>
        )}
      </div>
    </li>
  );
}

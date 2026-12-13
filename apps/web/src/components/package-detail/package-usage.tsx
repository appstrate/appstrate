// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Layers } from "lucide-react";
import { useAgentsAmong } from "../../hooks/use-packages";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { agentCardItem, type CardItem } from "../../lib/package-card-item";
import { useLocalListParams } from "../../lib/list-params";
import { matchesSearch } from "../../lib/strings";
import { PackagesTable } from "../packages-table";
import { usePackageColumns } from "../package-columns";
import { ListToolbar } from "../list-toolbar";
import { EmptyState, NoMatchState } from "../page-states";

/**
 * The agents depending on a package (`agentIds`, every one of the organization's, the package
 * detail's `agents`), as listed where the reader stands: the working space's, or in « Tous les
 * espaces » (and on the package's sheet) every reached space's, each naming its space and opening
 * there. Those not listed (another space's, or across spaces one active in no space the reader
 * reaches) are counted, once each, and the list says how many.
 */
export function PackageUsage({ agentIds }: { agentIds: readonly string[] }) {
  const { t } = useTranslation("agents");
  const spanning = useSpansSpaces();
  const { data: agents, isLoading, error } = useAgentsAmong(agentIds, spanning);
  const list = useLocalListParams();
  const columns = usePackageColumns("agent", spanning);
  const items: CardItem[] = (agents ?? []).map((agent) => agentCardItem(agent));
  const listed = new Set((agents ?? []).map((agent) => agent.id));
  const unlisted = agents ? agentIds.filter((id) => !listed.has(id)).length : 0;
  // In one space the others may be the reader's own agents of another space; across spaces they are
  // in spaces the reader does not open.
  const unlistedNote = t(spanning ? "packages.usageUnlisted" : "packages.usageElsewhere", {
    count: unlisted,
  });
  return (
    <>
      <ListToolbar
        search={{
          value: list.search,
          onChange: list.setSearch,
          placeholder: t("packages.usageSearch"),
        }}
        onReset={list.reset}
      />
      <PackagesTable
        tableId="package-usage"
        label={t("packages.usedBy")}
        columns={columns}
        items={items.filter((item) =>
          matchesSearch(list.search, [item.displayName, item.id, item.description]),
        )}
        isLoading={isLoading}
        failure={error}
        empty={
          list.search ? (
            <NoMatchState message={t("list.noMatch")} onReset={list.reset} />
          ) : (
            <EmptyState
              message={unlisted > 0 ? unlistedNote : t("packages.noAgents")}
              icon={Layers}
              compact
            />
          )
        }
      />
      {unlisted > 0 && items.length > 0 && (
        <p className="text-muted-foreground mt-3 text-sm" data-testid="package-usage-unlisted">
          {unlistedNote}
        </p>
      )}
    </>
  );
}

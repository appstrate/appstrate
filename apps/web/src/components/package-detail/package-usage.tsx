// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Layers } from "lucide-react";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { useAgentsAmong } from "../../hooks/use-packages";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { CATALOGUE_TYPE_LABEL_KEY } from "../../lib/catalogue-link";
import { agentCardItem, type CardItem } from "../../lib/package-card-item";
import { useLocalListParams } from "../../lib/list-params";
import { PACKAGE_TYPE_ICON } from "../../lib/package-type-icon";
import { matchesSearch } from "../../lib/strings";
import { PackagesTable } from "../packages-table";
import { usePackageColumns } from "../package-columns";
import { PackageIcon } from "../package-icon";
import { PropertyRow } from "../package-sheet/property-row";
import { SettingsGroup } from "../settings/setting-row";
import { ListToolbar } from "../list-toolbar";
import { EmptyState, NoMatchState } from "../page-states";

/** A package of the organization declaring the one the sheet shows (the detail's `dependents`). */
type Dependent = OrgPackageItemDetail["dependents"][number];

/**
 * « Utilisé par »: who declares a package, as its detail's `dependents` names them, split by the
 * sheet. The agents (`agentIds`) are listed where the reader stands: the working space's, or in
 * « Tous les espaces » every reached space's, each naming its space and opening there; the list
 * says how many of them it does not show. The other packages declaring it (`packages`: a skill
 * declaring a skill or an integration) are listed under them, each opening its own sheet when it
 * opens for the reader: they too hold the deletion back (`409 in_use`).
 */
export function PackageUsage({
  agentIds,
  packages,
}: {
  agentIds: readonly string[];
  packages: readonly Dependent[];
}) {
  const { t } = useTranslation("agents");
  const spanning = useSpansSpaces();
  const { data: agents, isLoading, error } = useAgentsAmong(agentIds, spanning);
  const list = useLocalListParams();
  const columns = usePackageColumns("agent", spanning);
  const items: CardItem[] = (agents ?? []).map((agent) => agentCardItem(agent));
  const listed = new Set((agents ?? []).map((agent) => agent.id));
  const unlisted = agents ? agentIds.filter((id) => !listed.has(id)).length : 0;
  const unlistedNote = t("packages.usageUnlisted", { count: unlisted });
  const matchingPackages = packages.filter((dependent) =>
    matchesSearch(list.search, [dependent.display_name, dependent.id]),
  );
  // No agent declares it but packages do: their section alone, no agents' empty state above it.
  const showAgents = agentIds.length > 0 || packages.length === 0;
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
      {showAgents && (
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
      )}
      {showAgents && unlisted > 0 && items.length > 0 && (
        <p className="text-muted-foreground mt-3 text-sm" data-testid="package-usage-unlisted">
          {unlistedNote}
        </p>
      )}
      {matchingPackages.length > 0 ? (
        <DeclaringPackages packages={matchingPackages} />
      ) : (
        // The search left nothing on the page: the agents' table, absent, cannot say so.
        !showAgents && <NoMatchState message={t("list.noMatch")} onReset={list.reset} />
      )}
    </>
  );
}

/** The packages declaring it, each by its icon, its name (to its sheet) and its kind. */
function DeclaringPackages({ packages }: { packages: readonly Dependent[] }) {
  const { t } = useTranslation(["agents", "settings"]);
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  const { data: library } = useCatalogueLibrary();
  return (
    <SettingsGroup
      title={t("packages.usageDeclaringPackages")}
      description={t("packages.usageDeclaringPackagesHint")}
      className="mt-8 mb-0"
    >
      <dl className="divide-border divide-y border-t" data-testid="package-usage-packages">
        {packages.map((dependent) => (
          <PropertyRow
            key={dependent.id}
            icon={PACKAGE_TYPE_ICON[dependent.type]}
            label={t(CATALOGUE_TYPE_LABEL_KEY[dependent.type], { ns: "settings" })}
          >
            <span className="flex min-w-0 items-center gap-2">
              <PackageIcon
                type={dependent.type}
                id={dependent.id}
                name={dependent.display_name}
                icon={libraryRow(library, dependent.id)?.icon}
                size="xs"
              />
              {opens(dependent.id) ? (
                <Link
                  to={sheet(dependent.id)}
                  className="min-w-0 truncate font-medium hover:underline"
                  title={dependent.id}
                >
                  {dependent.display_name}
                </Link>
              ) : (
                <span className="min-w-0 truncate font-medium" title={dependent.id}>
                  {dependent.display_name}
                </span>
              )}
            </span>
          </PropertyRow>
        ))}
      </dl>
    </SettingsGroup>
  );
}

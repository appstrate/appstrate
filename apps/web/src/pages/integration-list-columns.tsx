// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { IntegrationIndexItem } from "@appstrate/shared-types";
import type { DataColumn } from "../components/data-table";
import { PackageIcon } from "../components/package-icon";
import { PackageSharedFrom } from "../components/package-shared-from";
import { PackageSpaces } from "../components/package-spaces";
import { ReplacedBadge } from "../components/replaced-badge";
import { LocalUnavailableHint } from "../components/integration-source-label";
import { useCatalogueOriginColumn } from "../components/catalogue-columns";
import { CellIdentity, CellPlaceholder } from "../components/table-cells";
import { useOrg } from "../hooks/use-org";
import { packageCardItem } from "../lib/package-card-item";

/**
 * The integration table: the name over what the integration is (its source, its version, and its
 * spaces when `spanning`, an index across spaces), then one comparable fact per column.
 * `connectionCount` is the caller's own connections of an integration in a row's spaces
 * (`useConnectionCounts`); `undefined` while unknown, when the cell stays empty. An integration
 * that binds no connection (`authenticated: false`) has no count at all, drawn « — » like every
 * other fact that does not apply.
 */
export function useIntegrationListColumns(
  connectionCount: ((sourceId: string, spaceIds: readonly string[]) => number) | undefined,
  spanning: boolean,
): DataColumn<IntegrationIndexItem>[] {
  const { t } = useTranslation("settings");
  const origin = useCatalogueOriginColumn<IntegrationIndexItem>(useOrg().currentOrg?.name ?? "");

  return [
    {
      id: "name",
      header: t("integrations.col.name"),
      width: 188,
      elastic: true,
      // `PackageIcon size="sm"`'s box.
      placeholder: <CellPlaceholder icon="size-7 rounded-md" twoLines />,
      cell: (integration) => (
        <CellIdentity
          media={<PackageIcon type="integration" icon={integration.icon} size="sm" />}
          name={integration.name}
          marks={
            <>
              <ReplacedBadge replacedBy={integration.replaced_by} compact />
              <PackageSharedFrom
                homeSpaceId={integration.home_space_id}
                system={integration.source === "system"}
              />
            </>
          }
          detail={[
            t(`integrations.source.${integration.source_kind}`),
            integration.version && `v${integration.version}`,
          ]}
          detailNodes={[
            integration.source_kind === "local" && <LocalUnavailableHint key="local" />,
            spanning && (
              <PackageSpaces key="spaces" item={packageCardItem(integration, "integration")} />
            ),
          ]}
        />
      ),
    },
    origin,
    {
      id: "connections",
      header: t("integrations.col.connections"),
      // The uppercase header with its end padding needs 113px.
      width: 120,
      align: "end",
      cell: (integration) => {
        if (!integration.authenticated) {
          return (
            <span className="text-muted-foreground" title={t("integrations.connectionNotRequired")}>
              <span aria-hidden>—</span>
              <span className="sr-only">{t("integrations.connectionNotRequired")}</span>
            </span>
          );
        }
        if (!connectionCount) return null;
        const count = connectionCount(integration.id, integration.space_ids);
        return (
          <span className={count ? "tabular-nums" : "text-muted-foreground tabular-nums"}>
            {count}
          </span>
        );
      },
    },
  ];
}

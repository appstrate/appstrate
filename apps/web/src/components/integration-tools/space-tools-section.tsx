// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's tools in a space's Studio (Configuration › Outils): what the agents of this space
 * may call. The organization approves and blocks them, on the package's sheet; a space only
 * restricts. Whoever configures the integration here takes an allowed tool out of this space (a
 * space block) and puts it back, from the row's menu. « Tous les espaces » reads each tool as the
 * organization decided it, with the spaces that withdrew it on their own.
 */

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ArrowRight, CircleMinus, Undo2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { useSpaceToolBlocks } from "../../hooks/use-integrations";
import { useToolSpaceBlocks } from "../../hooks/use-org-integrations";
import { useOrgDetail } from "../../hooks/use-org";
import { memberLabel } from "../../lib/members";
import { toolStatusLabel } from "../../lib/tool-status";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import type { ToolCatalogEntry } from "../../lib/integration-tool-policy";
import { PackageToolCatalog } from "../package-detail/package-tool-catalog";
import { TableRowActions } from "../table-row-actions";
import { ToolSpaceBlocksPill } from "./tool-space-blocks-pill";

/** « Décidés par l'organisation », with the way to the sheet that decides when the reader opens it. */
function OrganizationDecidesCallout({ packageId }: { packageId: string }) {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  return (
    <Alert
      variant="info"
      role="note"
      data-testid="tool-space-callout"
      action={
        opens(packageId) ? (
          <Button
            variant="outline"
            size="sm"
            render={<Link to={sheet(packageId, { tab: "tools" })} />}
            data-testid="tool-space-manage"
          >
            {t("integrationTools.space.manage")}
            <ArrowRight aria-hidden />
          </Button>
        ) : undefined
      }
    >
      <AlertTitle>{t("integrationTools.space.calloutTitle")}</AlertTitle>
      <AlertDescription>{t("integrationTools.space.calloutDescription")}</AlertDescription>
    </Alert>
  );
}

export function SpaceToolsSection({
  packageId,
  catalog,
  canConfigure,
}: {
  packageId: string;
  /** The integration's `tool_catalog` as this space reads it. */
  catalog: readonly ToolCatalogEntry[];
  /** `integrations:configure` here: the reader withdraws and puts back. */
  canConfigure: boolean;
}) {
  const { t } = useTranslation("agents");
  const blocks = useSpaceToolBlocks(packageId);
  return (
    <div className="flex flex-col gap-4" data-testid="tool-space-section">
      <OrganizationDecidesCallout packageId={packageId} />
      <PackageToolCatalog
        tools={[...catalog]}
        rowActions={
          canConfigure
            ? (tool) => (
                <TableRowActions
                  menuLabel={t("editor.rowActions", { name: tool.name })}
                  isPending={blocks.isBusy(tool.name)}
                  actions={[
                    {
                      id: "restore",
                      label: t("integrationTools.space.restore"),
                      icon: Undo2,
                      hidden: !(tool.status === "blocked" && tool.block_level === "space"),
                      onSelect: () => blocks.unblock(tool.name),
                      testId: `tool-space-restore-${tool.name}`,
                    },
                    {
                      id: "withdraw",
                      label: t("integrationTools.space.withdraw"),
                      icon: CircleMinus,
                      destructive: true,
                      hidden: tool.status !== "available",
                      onSelect: () => blocks.block(tool.name),
                      testId: `tool-space-withdraw-${tool.name}`,
                    },
                  ]}
                />
              )
            : undefined
        }
      />
    </div>
  );
}

/**
 * « Tous les espaces »: each tool as the organization decided it (decided on the package's sheet,
 * never here), and under it the team spaces that withdrew it on their own, each put back from the
 * pill where the reader configures the integration there.
 */
export function SpacesToolsSection({
  packageId,
  catalog,
}: {
  packageId: string;
  /** The integration's `tool_catalog`: its `organization_status` is the same from every space. */
  catalog: readonly ToolCatalogEntry[];
}) {
  const { t } = useTranslation("agents");
  const spaceBlocks = useToolSpaceBlocks(packageId).data;
  const members = useOrgDetail().data?.members;
  const nameOf = (userId: string) => {
    const member = members?.find((candidate) => candidate.userId === userId);
    return member ? memberLabel(member) : null;
  };
  const blocksOf = new Map(spaceBlocks?.map((tool) => [tool.tool_name, tool.spaces]));
  const tools = catalog.map((tool) => ({
    ...tool,
    status: tool.organization_status,
    block_level: tool.organization_status === "blocked" ? ("organization" as const) : undefined,
  }));
  return (
    <div className="flex flex-col gap-4" data-testid="tool-spaces-section">
      <OrganizationDecidesCallout packageId={packageId} />
      <PackageToolCatalog
        tools={tools}
        overrides={(tool) => {
          const spaces = blocksOf.get(tool.name);
          // A tool the organization blocks is blocked everywhere: the spaces' blocks change nothing.
          return spaces && tool.status !== "blocked" && tool.status !== undefined ? (
            <ToolSpaceBlocksPill
              packageId={packageId}
              toolName={tool.name}
              spaces={spaces}
              organization={toolStatusLabel({ ...tool, status: tool.status }, t)}
              nameOf={nameOf}
            />
          ) : null;
        }}
      />
    </div>
  );
}

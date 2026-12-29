// SPDX-License-Identifier: Apache-2.0

/**
 * A package sheet's Aperçu: what it is, what it needs, where it is placed. What a space does with
 * it (its activation, its configuration, its runs) is that space's Studio page, linked from each
 * placement.
 */

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { Boxes, Clock, Hash, House, TextCursorInput, Wrench } from "lucide-react";
import type { PackageType } from "@appstrate/core/validation";
import type { AgentDetail, OrgPackageItemDetail } from "@appstrate/shared-types";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { getOrderedKeys, type SchemaWrapper } from "@appstrate/core/form";
import { libraryRow, useCatalogueLibrary, type LibraryPackageItem } from "../../hooks/use-library";
import { useStudioPath } from "../../hooks/use-scope";
import { useSpaces } from "../../hooks/use-spaces";
import { isSpaceId, packageRest } from "../../lib/addresses";
import { formatDateField } from "../../lib/format-date";
import { availabilityLabel } from "../../lib/package-availability";
import { packageOwnerName } from "../../lib/package-owner";
import { spaceLabel } from "../../lib/space-label";
import { isSpaceEnterable } from "../../lib/space-lists";
import { SettingsGroup } from "../settings/setting-row";
import { ManifestOverview } from "../package-manifest/manifest-overview";
import { PackageOverview } from "../package-detail/package-overview";
import { getResourceEntries } from "../agent-editor/utils";
import { PackageIdValue } from "../package-id-value";
import { PropertyRow } from "./property-row";

/** The input fields an input wrapper asks for, in form order (`getOrderedKeys`), by their title. */
function inputNames(input: unknown): string[] {
  const wrapper = input as Partial<SchemaWrapper> | null | undefined;
  const schema = wrapper?.schema;
  if (!schema?.properties) return [];
  return getOrderedKeys(schema, wrapper?.property_order).map(
    (key) => schema.properties[key]?.title ?? key,
  );
}

/**
 * What an agent asks for and uses: the live package's from its detail, a published version's
 * from that version's manifest (`manifest`), never the live one under a version's address.
 */
function agentComposition(agent: AgentDetail, manifest: unknown, historical: boolean) {
  if (!historical) {
    return {
      inputs: inputNames(agent.input),
      skills: agent.dependencies.skills ?? [],
      integrations: agent.dependencies.integrations.map((entry) => entry.id),
    };
  }
  const record =
    typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>) : {};
  return {
    inputs: inputNames(record.input),
    skills: getResourceEntries(record, "skills").map((entry) => ({
      id: entry.id,
      name: undefined,
    })),
    integrations: parseManifestIntegrations(record).map((entry) => entry.id),
  };
}

export function SheetOverview({
  type,
  row,
  agent,
  other,
  description,
  manifest,
  content,
  historical,
  onOpenTab,
}: {
  type: PackageType;
  row: LibraryPackageItem;
  agent?: AgentDetail;
  other?: OrgPackageItemDetail;
  /** The version read's own: a published version carries its description. */
  description: string;
  manifest: unknown;
  /** A skill's SKILL.md, of the version read. */
  content?: string | null;
  historical: boolean;
  onOpenTab: (tab: "files" | "used-by" | "access") => void;
}) {
  const { t } = useTranslation(["settings", "agents", "common"]);
  const { data: listed } = useSpaces();
  const studio = useStudioPath();
  // The library names a dependency the reader may read; one it does not list keeps its id.
  const { data: library } = useCatalogueLibrary();
  const nameOf = (id: string) => libraryRow(library, id)?.name || id;
  const home = listed?.find((space) => space.id === row.home_space_id);
  // The package's own timestamp: it dates no version, so a version read shows none.
  const updatedAt = historical ? undefined : (agent?.updatedAt ?? other?.updatedAt);
  const composition = agent ? agentComposition(agent, manifest, historical) : undefined;
  const agentInputs = composition?.inputs ?? [];
  const agentSkills = composition?.skills ?? [];
  const agentIntegrations = composition?.integrations ?? [];
  // Placed spaces the reader lists, in the library's order; one they cannot list is not named.
  const placements = row.placements.flatMap((placement) => {
    const space = listed?.find((entry) => entry.id === placement.space_id);
    return placement.state !== "none" && space ? [{ placement, space }] : [];
  });

  return (
    <div className="flex flex-col">
      {description && <p className="mb-6 text-sm">{description}</p>}

      <SettingsGroup title={t("orgSettings.tabGeneral")}>
        <dl className="divide-border divide-y border-t">
          {row.source === "system" ? (
            <PropertyRow icon={House} label={t("catalogue.homeSpace")}>
              {t("catalogue.sourceSystem")}
            </PropertyRow>
          ) : (
            home && (
              <PropertyRow
                icon={House}
                label={t("catalogue.homeSpace")}
                hint={t("catalogue.sheet.homeHint")}
              >
                {packageOwnerName(home, t)}
              </PropertyRow>
            )
          )}
          {updatedAt && (
            <PropertyRow icon={Clock} label={t("catalogue.sheet.updated")}>
              {formatDateField(updatedAt, "date")}
            </PropertyRow>
          )}
          <PropertyRow icon={Hash} label={t("catalogue.identifier")}>
            <PackageIdValue id={row.id} />
          </PropertyRow>
          {agentInputs.length > 0 && (
            <PropertyRow icon={TextCursorInput} label={t("catalogue.sheet.inputs")}>
              {agentInputs.join(", ")}
            </PropertyRow>
          )}
        </dl>
      </SettingsGroup>

      {agent && (
        <SettingsGroup title={t("catalogue.sheet.dependencies")}>
          <dl className="divide-border divide-y border-t">
            <PropertyRow
              icon={Boxes}
              label={t("common:nav.integrations")}
              hint={
                agentIntegrations.length > 0 ? t("catalogue.sheet.integrationsHint") : undefined
              }
            >
              {agentIntegrations.length > 0
                ? agentIntegrations.map(nameOf).join(", ")
                : t("catalogue.sheet.none")}
            </PropertyRow>
            {agentSkills.length > 0 && (
              <PropertyRow
                icon={Wrench}
                label={t("common:nav.skills")}
                hint={t("catalogue.sheet.skillsHint")}
              >
                {agentSkills.map((skill) => skill.name ?? nameOf(skill.id)).join(", ")}
              </PropertyRow>
            )}
          </dl>
        </SettingsGroup>
      )}

      <SettingsGroup
        title={t("agents:sheet.placements")}
        description={t("agents:sheet.placementsHint")}
      >
        {row.active_by_default ? (
          <p className="text-sm">{t("catalogue.orgOffer.defaultActive")}</p>
        ) : placements.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t("agents:sheet.placementsNone")}</p>
        ) : (
          <ul className="divide-border divide-y border-t" data-testid="sheet-placements">
            {placements.map(({ placement, space }) => {
              const { key, params } = availabilityLabel(placement, type);
              return (
                <li key={space.id} className="flex min-h-10 items-center gap-4 py-1.5 text-sm">
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {spaceLabel(space, t)}
                  </span>
                  <span className="text-muted-foreground shrink-0 text-xs">{t(key, params)}</span>
                  {isSpaceEnterable(space) && isSpaceId(space.id) && (
                    <Link
                      to={studio(packageRest(type, row.id), space.id)}
                      // One link per space: its accessible name says which.
                      aria-label={t("agents:sheet.openInStudioOf", { space: spaceLabel(space, t) })}
                      className="text-primary shrink-0 text-xs hover:underline"
                    >
                      {t("agents:sheet.openInStudio")}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {!row.is_assistant && (
          <button
            type="button"
            onClick={() => onOpenTab("access")}
            className="text-primary mt-3 w-fit text-sm font-medium hover:underline"
          >
            {t("agents:sheet.manageAccess")}
          </button>
        )}
      </SettingsGroup>

      {type === "skill" && (
        <div className="mb-8">
          <PackageOverview
            content={content}
            historical={historical}
            agentCount={row.used_by_agents}
            onOpenFiles={() => onOpenTab("files")}
            onOpenUsage={() => onOpenTab("used-by")}
          />
        </div>
      )}

      <ManifestOverview manifest={manifest} />
    </div>
  );
}

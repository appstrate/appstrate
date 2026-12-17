// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { BrainCircuit, CalendarClock, Gauge, Globe, Plug, SlidersHorizontal } from "lucide-react";
import type { AgentDetail } from "@appstrate/shared-types";
import { RoleLimitNotice } from "../role-limit-notice";
import { usePermissions } from "../../hooks/use-permissions";
import { useAdmittingSpaces, useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useSpacesFor } from "../../hooks/use-space-action";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { useConfiguresPackage } from "../../hooks/use-org-package-settings";
import { useAgentRunSize } from "../../hooks/use-run-size";
import {
  CONFIGURATION_TAB,
  SECTION_PARAM,
  type ConfigurationSection,
} from "../../lib/settings-section-href";
import {
  agentConfigurationSections,
  agentDeclares,
  agentSectionVisible,
  resolveAgentConfigurationSection,
  SECTION_PERMISSION,
} from "../../lib/agent-configuration-sections";
import { SettingsRailView } from "../settings/settings-rail-view";
import { AgentConfigurationView } from "./agent-configuration-view";

/** What the schedules section, the one refusable section no `SECTION_PERMISSION` names, asks. */
const SCHEDULES_READ = ["schedules:read"];

const SECTION_ICONS: Record<ConfigurationSection, typeof BrainCircuit> = {
  model: BrainCircuit,
  proxy: Globe,
  size: Gauge,
  inputs: SlidersHorizontal,
  connections: Plug,
  schedules: CalendarClock,
};

/**
 * An agent's Configuration tab: what is set in a space (spec §6.2). What the agent IS for every
 * space (its definition, files, versions) is edited on its sheet.
 */
export function AgentConfigurationRail({
  packageId,
  detail,
}: {
  packageId: string;
  detail: AgentDetail;
}) {
  const { t } = useTranslation("agents");
  const { can } = usePermissions();
  // In « Tous les espaces » a section opens where some space of the agent's grants it: a setting
  // among its active spaces, or for whoever sets the organization's level; the schedules, which
  // span spaces, where some space admits their list. With a space selected, each is that space's.
  const spanning = useSpansSpaces();
  const scheduleSpaces = useAdmittingSpaces("schedules");
  const readsSchedules = spanning ? scheduleSpaces.length > 0 : can("schedules:read");
  const configures = useConfiguresPackage("agent", detail.space_ids);
  const readsIntegrations = useSpacesFor(
    { permission: "integrations:read" },
    detail.space_ids,
  ).offered;
  const grants: Record<string, boolean | undefined> = {
    "agents:configure": configures,
    "integrations:read": readsIntegrations,
  };
  // A refused section names the space the page reads in, naming none where no space opens it.
  const readSpaceId = useCurrentSpaceId();
  // Every section stays in the rail for every role; one the role does not open is marked with a
  // lock and its panel says why (`RoleLimitNotice`).
  const sectionGrants = {
    grants: (permission: string) => !!grants[permission],
    readsSchedules,
  };
  const { data: runSize } = useAgentRunSize(packageId);
  const declares = agentDeclares(detail, runSize?.sandboxed !== false);
  const groups = [
    {
      title: t("detail.tabConfiguration"),
      items: agentConfigurationSections(declares).map((item) => ({
        id: item.id,
        icon: SECTION_ICONS[item.id],
        label: t(item.labelKey),
        locked: !agentSectionVisible(item.id, sectionGrants),
      })),
    },
  ];
  const resolve = (requested: string | null): ConfigurationSection =>
    resolveAgentConfigurationSection(requested, sectionGrants, declares);

  return (
    <SettingsRailView
      param={SECTION_PARAM}
      tab={CONFIGURATION_TAB}
      label={t("detail.tabConfiguration")}
      groups={groups}
      resolve={resolve}
    >
      {({ active }) => {
        const permission = SECTION_PERMISSION[active];
        return agentSectionVisible(active, sectionGrants) ? (
          <AgentConfigurationView packageId={packageId} detail={detail} section={active} />
        ) : (
          <div className="p-6">
            <RoleLimitNotice
              refusal={{
                refusal: "agents:detail.roleLimit.section",
                needs: permission ? [permission] : SCHEDULES_READ,
                spaceId: readSpaceId,
              }}
            >
              {readSpaceId === null ? t("detail.roleLimit.noSpace") : undefined}
            </RoleLimitNotice>
          </div>
        );
      }}
    </SettingsRailView>
  );
}

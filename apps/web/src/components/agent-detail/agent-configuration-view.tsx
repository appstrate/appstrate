// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { AgentDetail } from "@appstrate/shared-types";
import { AgentConfigurationTab } from "../package-detail/agent-configuration-tab";
import { AgentConnectionsSection } from "../package-detail/agent-connections-section";
import { AgentSchedulesTab } from "../package-detail/agent-tabs";
import { SettingsHeading } from "../settings/settings-heading";
import { useOverviewMode } from "../../hooks/use-overview-mode";
import { setInEachSpace, type ConfigurationSection } from "../../lib/settings-section-href";

/** Each section's heading; `organizationDescriptionKey`: its description in « Tous les espaces ». */
const CONFIGURATION_SECTION_TEXT: Record<
  ConfigurationSection,
  { labelKey: string; descriptionKey: string; organizationDescriptionKey?: string }
> = {
  model: {
    labelKey: "detail.configuration.model",
    descriptionKey: "detail.configuration.modelIntro",
  },
  proxy: {
    labelKey: "detail.configSectionProxy",
    descriptionKey: "detail.configuration.proxyIntro",
  },
  size: {
    labelKey: "detail.configSectionRunSize",
    descriptionKey: "detail.configuration.runSizeIntro",
  },
  inputs: {
    labelKey: "detail.configuration.inputsShort",
    descriptionKey: "detail.configuration.inputsDescription",
    organizationDescriptionKey: "detail.configuration.inputsDescriptionOrganization",
  },
  connections: {
    labelKey: "detail.configuration.connections",
    descriptionKey: "detail.configuration.connectionsDescription",
    organizationDescriptionKey: "detail.configuration.connectionsPerSpace",
  },
  schedules: {
    labelKey: "detail.configuration.schedulesShort",
    descriptionKey: "detail.configuration.schedulesDescription",
  },
};

export function AgentConfigurationView({
  packageId,
  detail,
  section,
}: {
  packageId: string;
  detail: AgentDetail;
  section: ConfigurationSection;
}) {
  const { t } = useTranslation("agents");
  const { on: overview } = useOverviewMode();
  const perSpace = overview && setInEachSpace("agent", section);

  const sectionBody = (() => {
    if (section === "model" || section === "proxy" || section === "size" || section === "inputs") {
      return <AgentConfigurationTab packageId={packageId} section={section} />;
    }
    // Set per space.
    if (section === "connections") {
      return perSpace ? null : <AgentConnectionsSection packageId={packageId} detail={detail} />;
    }
    return <AgentSchedulesTab packageId={packageId} />;
  })();

  const text = CONFIGURATION_SECTION_TEXT[section];
  const description = t((overview && text.organizationDescriptionKey) || text.descriptionKey);

  return (
    <section className="min-w-0 p-6">
      <SettingsHeading title={t(text.labelKey)} description={description} />
      <div>{sectionBody}</div>
    </section>
  );
}

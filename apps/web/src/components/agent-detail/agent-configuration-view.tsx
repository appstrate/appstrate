// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { AgentDetail } from "@appstrate/shared-types";
import type { SchemaWrapper } from "@appstrate/core/form";
import { AgentConfigurationTab } from "../package-detail/agent-configuration-tab";
import { AgentConnectionsSection } from "../package-detail/agent-connections-section";
import { AgentSchedulesTab } from "../package-detail/agent-tabs";
import { SettingsHeading } from "../settings/settings-heading";
import { ConfigurationSpace, SpaceSettingNotice } from "../configuration-space";
import { useAgentSpaceAction } from "../../hooks/use-agent-run-space";
import type { ConfigurationSection } from "../../lib/settings-section-href";

const CONFIGURATION_SECTION_TEXT: Record<
  ConfigurationSection,
  { labelKey: string; descriptionKey: string }
> = {
  model: {
    labelKey: "detail.configuration.model",
    descriptionKey: "detail.configuration.modelIntro",
  },
  proxy: {
    labelKey: "detail.configSectionProxy",
    descriptionKey: "detail.configuration.proxyIntro",
  },
  inputs: {
    labelKey: "detail.configuration.inputsShort",
    descriptionKey: "detail.configuration.inputsDescription",
  },
  connections: {
    labelKey: "detail.configuration.connections",
    descriptionKey: "detail.configuration.connectionsDescription",
  },
  schedules: {
    labelKey: "detail.configuration.schedulesShort",
    descriptionKey: "detail.configuration.schedulesDescription",
  },
};

/**
 * The space an agent's section is shown from, in « Tous les espaces » (`ConfigurationSpace`):
 * one of `spaceIds` granting `permission` — its active spaces (`space_ids`, the header's tiles)
 * for a space setting — the agent read there on entering.
 */
export function AgentConfigurationSpace({
  packageId,
  spaceIds,
  permission,
}: {
  packageId: string;
  spaceIds: readonly string[];
  permission: string;
}) {
  const { t } = useTranslation("agents");
  const enter = useAgentSpaceAction(packageId, permission, spaceIds);
  return (
    <ConfigurationSpace
      label={t("detail.configuration.spaceLabel")}
      choiceLabel={t("detail.configuration.spaceChoice")}
      spaceIds={spaceIds}
      enter={enter}
    />
  );
}

/**
 * A space setting of the agent read in « Tous les espaces »: its heading, then the note sending
 * the reader into one of the spaces granting `permission` among the agent's active ones
 * (`space_ids`), where the fields are.
 */
export function AgentSpaceSettingNotice({
  packageId,
  spaceIds,
  permission,
  section,
}: {
  packageId: string;
  spaceIds: readonly string[];
  permission: string;
  section: ConfigurationSection;
}) {
  const { t } = useTranslation("agents");
  const enter = useAgentSpaceAction(packageId, permission, spaceIds);
  const text = CONFIGURATION_SECTION_TEXT[section];
  return (
    <section className="min-w-0 p-6">
      <SettingsHeading title={t(text.labelKey)} description={t(text.descriptionKey)} />
      <SpaceSettingNotice
        enter={enter}
        message={t("detail.configuration.spaceOnly")}
        choiceLabel={t("detail.configuration.spaceChoice")}
        noSpace={t("detail.configuration.pickSpaceHint")}
      />
    </section>
  );
}

export function AgentConfigurationView({
  packageId,
  detail,
  inputWrapperOverride,
  isHistorical,
  section,
}: {
  packageId: string;
  detail: AgentDetail;
  /** The pinned version's input wrapper, when a version is pinned. */
  inputWrapperOverride?: SchemaWrapper;
  isHistorical?: boolean;
  section: ConfigurationSection;
}) {
  const { t } = useTranslation("agents");
  const sharedConfigurationProps = {
    packageId,
    inputWrapperOverride,
    isHistorical,
  };

  const sectionBody = (() => {
    if (section === "model" || section === "proxy" || section === "inputs") {
      return <AgentConfigurationTab {...sharedConfigurationProps} section={section} />;
    }
    // Both are set per space, whatever version is being read.
    if (section === "connections") {
      return <AgentConnectionsSection packageId={packageId} detail={detail} />;
    }
    return <AgentSchedulesTab packageId={packageId} />;
  })();

  const text = CONFIGURATION_SECTION_TEXT[section];

  return (
    <section className="min-w-0 p-6">
      <SettingsHeading title={t(text.labelKey)} description={t(text.descriptionKey)} />
      <div>{sectionBody}</div>
    </section>
  );
}

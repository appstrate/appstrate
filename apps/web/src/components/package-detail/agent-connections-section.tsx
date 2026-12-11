// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Unplug } from "lucide-react";
import { EmptyState } from "../page-states";
import { AgentIntegrationsBlock } from "./agent-integrations-block";
import type { AgentDetail } from "@appstrate/shared-types";
import { useSettingLevel } from "../../hooks/use-org-package-settings";

interface AgentConnectionsSectionProps {
  packageId: string;
  detail: AgentDetail;
}

/**
 * Agent "Connexions" tab: the integrations the agent declares that bind a connection, each with
 * its picker in a space, or with the organization's connections in « Tous les espaces ».
 */
export function AgentConnectionsSection({ packageId, detail }: AgentConnectionsSectionProps) {
  const { t } = useTranslation(["agents"]);
  const { level, canWrite } = useSettingLevel("integration");

  return (
    <AgentIntegrationsBlock
      entries={detail.dependencies.integrations}
      agentPackageId={packageId}
      organization={
        level === "organization"
          ? { canWrite, agentName: detail.display_name ?? packageId }
          : undefined
      }
      empty={
        <EmptyState
          message={t("detail.emptyConnections")}
          hint={t("detail.emptyConnectionsHint")}
          icon={Unplug}
          compact
        />
      }
    />
  );
}

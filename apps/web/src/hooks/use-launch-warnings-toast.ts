// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { $api } from "../api/client";
import i18n from "../i18n";
import { authStore } from "../stores/auth-store";
import { useIntegrationNames } from "./use-integrations";
import { usePermissions } from "./use-permissions";
import { useCanReach } from "./use-can-reach";
import { agentConnectionsTabVisible } from "../lib/agent-configuration-sections";
import { packageRest } from "../lib/addresses";
import { agentConfigurationHref } from "../lib/settings-section-href";
import { splitPackageRef } from "../lib/package-paths";
import {
  isViewersLaunch,
  launchWarningsToast,
  connectActionHelps,
  launchReadinessSpace,
  warnedIntegrationIds,
  type LaunchTarget,
  type LaunchWarning,
} from "../lib/launch-warnings";
import { scopeHeader } from "../lib/scoping-headers";
import { useCurrentOrgId, useCurrentSpaceId, useStudioPath } from "./use-scope";

/**
 * Toasts which integrations a launch or schedule write starts without, once their names are
 * known (fire-and-forget). "Connecter" opens the agent's Configuration › Connexions, whose pickers
 * hold the VIEWER's connections: offered only when the run is theirs, and when the tab can connect
 * or choose there (readiness' `can_add_connection`, read in the launch's space: the space may block
 * member connections). `spaceId`: the space the launch or schedule write named, `null` the working one.
 */
export function useLaunchWarningsToast() {
  const navigate = useNavigate();
  const studio = useStudioPath();
  const integrationNames = useIntegrationNames();
  const { can } = usePermissions();
  const canReach = useCanReach();
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const workingSpaceId = useCurrentSpaceId();
  const canAddConnection = (agentPackageId: string, spaceId: string) =>
    qc
      .fetchQuery(
        $api.queryOptions("get", "/api/agents/{scope}/{name}/connection-readiness", {
          params: {
            path: splitPackageRef(agentPackageId),
            header: scopeHeader({ orgId, spaceId }),
          },
        }),
      )
      .then(
        (readiness) => (integrationId: string) =>
          readiness.integrations.some(
            (i) => i.integration_package_id === integrationId && i.resolution.can_add_connection,
          ),
        () => () => false,
      );
  return (
    target: LaunchTarget,
    agentPackageId: string,
    warnings: readonly LaunchWarning[],
    spaceId: string | null,
  ) => {
    // Checked first: a launch without warnings costs no name lookup.
    const integrationIds = warnedIntegrationIds(warnings);
    if (integrationIds.length === 0) return;
    const agentPath = studio(packageRest("agent", agentPackageId));
    const tabOffered =
      isViewersLaunch(target, authStore.getState().user?.id) &&
      canReach(agentPath) &&
      agentConnectionsTabVisible(can);
    const readinessSpace = tabOffered
      ? launchReadinessSpace(warnings, spaceId, workingSpaceId)
      : null;
    void Promise.all([
      integrationNames(integrationIds),
      readinessSpace ? canAddConnection(agentPackageId, readinessSpace) : () => false,
    ]).then(([nameOf, canAdd]) => {
      const content = launchWarningsToast({ kind: target.kind, warnings, nameOf });
      if (!content) return;
      const canConnect = tabOffered && connectActionHelps(warnings, canAdd);
      toast.warning(content.message, {
        description: content.description,
        ...(canConnect
          ? {
              action: {
                label: i18n.t("detail.integrationConnect", { ns: "agents" }),
                onClick: () => navigate(agentConfigurationHref(agentPath, "connections")),
              },
            }
          : {}),
      });
    });
  };
}

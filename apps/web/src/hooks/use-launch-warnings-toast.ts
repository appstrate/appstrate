// SPDX-License-Identifier: Apache-2.0

import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import i18n from "../i18n";
import { authStore } from "../stores/auth-store";
import { useIntegrationNames } from "./use-integrations";
import { usePermissions } from "./use-permissions";
import { useCanReach } from "./use-can-reach";
import { agentConnectionsTabVisible } from "../lib/agent-configuration-sections";
import { packageRest } from "../lib/addresses";
import { agentConfigurationHref } from "../lib/settings-section-href";
import {
  isViewersLaunch,
  launchWarningsToast,
  warnedIntegrationIds,
  type LaunchTarget,
  type LaunchWarning,
} from "../lib/launch-warnings";
import { useStudioPath } from "./use-scope";

/**
 * Toasts which integrations a launch or schedule write starts without, once their names are
 * known (fire-and-forget). "Connecter" opens the agent's Configuration › Connexions, whose pickers
 * hold the VIEWER's connections: offered only when the run is theirs.
 */
export function useLaunchWarningsToast() {
  const navigate = useNavigate();
  const studio = useStudioPath();
  const integrationNames = useIntegrationNames();
  const { can } = usePermissions();
  const canReach = useCanReach();
  return (target: LaunchTarget, agentPackageId: string, warnings: readonly LaunchWarning[]) => {
    // Checked first: a launch without warnings costs no name lookup.
    const integrationIds = warnedIntegrationIds(warnings);
    if (integrationIds.length === 0) return;
    void integrationNames(integrationIds).then((nameOf) => {
      const content = launchWarningsToast({ kind: target.kind, warnings, nameOf });
      if (!content) return;
      const agentPath = studio(packageRest("agent", agentPackageId));
      const canConnect =
        content.connectable &&
        isViewersLaunch(target, authStore.getState().user?.id) &&
        canReach(agentPath) &&
        agentConnectionsTabVisible(can);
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

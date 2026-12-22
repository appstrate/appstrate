// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { $api } from "../api/client";
import i18n from "../i18n";
import { authStore } from "../stores/auth-store";
import { useIntegrationNames } from "./use-integrations";
import { useRowSpaceGrants } from "./use-permissions";
import { useCanReach } from "./use-can-reach";
import { useAppConfig } from "./use-app-config";
import { splitPackageRef } from "../lib/package-paths";
import {
  connectActionHref,
  launchWarningsToast,
  skillScriptsToast,
  skillsContextToast,
  timeoutToast,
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
 * known (fire-and-forget), which skills' scripts its runs cannot execute, that the skills loaded
 * at start fill the model's context, and that its runs end before the agent's timeout. "Connecter" opens the agent's Configuration ›
 * Connexions in the launch's space (`connectActionHref`), when the tab can connect or choose there
 * (readiness' `can_add_connection`: the space may block member connections). `spaceId`: the space
 * the launch or schedule write named, `null` the working one.
 */
export function useLaunchWarningsToast() {
  const navigate = useNavigate();
  const studio = useStudioPath();
  const integrationNames = useIntegrationNames();
  const grants = useRowSpaceGrants();
  const canReach = useCanReach();
  const { localIntegrations } = useAppConfig().features;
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
    for (const notice of [
      skillScriptsToast(warnings, localIntegrations),
      skillsContextToast(warnings),
      timeoutToast(warnings),
    ]) {
      if (notice) toast.warning(notice.message, { description: notice.description });
    }
    // Checked first: a launch without warnings costs no name lookup.
    const integrationIds = warnedIntegrationIds(warnings);
    if (integrationIds.length === 0) return;
    const connectHref = connectActionHref({
      target,
      viewerId: authStore.getState().user?.id,
      agentPackageId,
      launchSpaceId: spaceId,
      workingSpaceId,
      studio,
      canReach,
      grants,
    });
    const readinessSpace = connectHref
      ? launchReadinessSpace(warnings, spaceId, workingSpaceId)
      : null;
    void Promise.all([
      integrationNames(integrationIds),
      readinessSpace ? canAddConnection(agentPackageId, readinessSpace) : () => false,
    ]).then(([nameOf, canAdd]) => {
      const content = launchWarningsToast({ kind: target.kind, warnings, nameOf });
      if (!content) return;
      toast.warning(content.message, {
        description: content.description,
        ...(connectHref && connectActionHelps(warnings, canAdd)
          ? {
              action: {
                label: i18n.t("detail.integrationConnect", { ns: "agents" }),
                onClick: () => navigate(connectHref),
              },
            }
          : {}),
      });
    });
  };
}

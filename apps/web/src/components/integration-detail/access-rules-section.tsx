// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Lock } from "lucide-react";
import { OptionSelect } from "@/components/app-ui/option-select";
import { SaveFeedback } from "../settings/save-feedback";
import { useUpdateIntegrationSettings } from "../../hooks/use-integrations";
import { OrgDefaultSection } from "./org-default-section";
import { PinManagementSection } from "./pin-management-section";

/**
 * Paramètres › Règles de connexion: who may create a connection, the permission sets proposed
 * when one is created (`scopeSets`), the space's default and the per-agent exceptions. Set by a
 * configurer.
 *
 * `existingOnly` (no authentication method left): the default and the exceptions show only what
 * is stored, so a configurer can still remove it.
 */
export function AccessRulesSection({
  packageId,
  blockUserConnections,
  organizationBlocks,
  showBlockToggle = true,
  existingOnly = false,
  scopeSets,
}: {
  packageId: string;
  /** The EFFECTIVE flag: the space's own or the organization's. */
  blockUserConnections: boolean;
  /** The organization imposes it: the space cannot lift it. */
  organizationBlocks: boolean;
  /** Off in « Tous les espaces », where the rule is the organization's (`OrganizationBlockSection`). */
  showBlockToggle?: boolean;
  existingOnly?: boolean;
  scopeSets?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-8" data-testid="access-rules-section">
      {showBlockToggle && (
        <BlockUserConnectionsToggle
          packageId={packageId}
          initialBlocked={blockUserConnections}
          imposed={organizationBlocks}
        />
      )}
      {scopeSets}
      <OrgDefaultSection packageId={packageId} existingOnly={existingOnly} />
      <PinManagementSection packageId={packageId} existingOnly={existingOnly} />
    </div>
  );
}

function BlockUserConnectionsToggle({
  packageId,
  initialBlocked,
  imposed,
}: {
  packageId: string;
  initialBlocked: boolean;
  imposed: boolean;
}) {
  const { t } = useTranslation("settings");
  const updateSettings = useUpdateIntegrationSettings();
  // Drives the control from server state. A pending mutation reads the
  // about-to-be-applied value, idle reads the latest fetched value.
  const blocked =
    updateSettings.isPending && updateSettings.variables?.params.path.packageId === packageId
      ? updateSettings.variables.body.block_user_connections
      : initialBlocked;
  return (
    <div className="grid gap-6 md:grid-cols-2" data-testid="block-user-connections-section">
      <div className="min-w-0">
        <p id="account-creation-label" className="mb-3 text-sm font-medium">
          {t("integration.admin.creation.title")}
        </p>
        <OptionSelect
          value={blocked || imposed ? "admins" : "members"}
          disabled={updateSettings.isPending || imposed}
          onValueChange={(value) =>
            updateSettings.mutate({
              params: { path: { packageId } },
              body: { block_user_connections: value === "admins" },
            })
          }
          aria-labelledby="account-creation-label"
          data-testid="block-user-connections-toggle"
          options={(["admins", "members"] as const).map((value) => ({
            value,
            label: t(`integration.admin.creation.${value}`),
          }))}
        />
        {imposed && (
          <p
            className="text-muted-foreground mt-1.5 inline-flex items-center gap-1.5 text-xs"
            data-testid="block-imposed-hint"
          >
            <Lock className="size-3.5" aria-hidden />
            {t("packageOrg.imposed")}
          </p>
        )}
        <div className="mt-1.5">
          <SaveFeedback
            pending={updateSettings.isPending}
            success={updateSettings.isSuccess}
            error={updateSettings.isError}
          />
        </div>
      </div>
    </div>
  );
}

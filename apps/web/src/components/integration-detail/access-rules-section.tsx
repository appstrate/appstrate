// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Lock } from "lucide-react";
import { OptionSelect } from "@/components/app-ui/option-select";
import { SaveFeedback } from "../settings/save-feedback";
import { SettingsGroup } from "../settings/setting-row";
import { SettingsSkeleton } from "../loading-skeletons";
import { ErrorState } from "../page-states";
import { RoleLimitNotice } from "../role-limit-notice";
import { useUpdateIntegrationSettings } from "../../hooks/use-integrations";
import {
  useOrgPackageSettings,
  useUpdateOrgPackageSettings,
} from "../../hooks/use-org-package-settings";
import { usePermissions } from "../../hooks/use-permissions";
import { orgBlockBody } from "../../lib/org-package-settings";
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
  /** Off in « Tous les espaces », where the rule is the organization's (`OrganizationBlockToggle`). */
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
  const updateSettings = useUpdateIntegrationSettings();
  // Drives the control from server state. A pending mutation reads the
  // about-to-be-applied value, idle reads the latest fetched value.
  const blocked =
    updateSettings.isPending && updateSettings.variables?.params.path.packageId === packageId
      ? updateSettings.variables.body.block_user_connections
      : initialBlocked;
  return (
    <BlockUserConnectionsControl
      testIdPrefix=""
      blocked={blocked}
      imposed={imposed}
      disabled={updateSettings.isPending}
      mutation={updateSettings}
      onChange={(next) =>
        updateSettings.mutate({
          params: { path: { packageId } },
          body: { block_user_connections: next },
        })
      }
    />
  );
}

/**
 * The same rule at the ORGANIZATION level, in « Tous les espaces »: blocked there, it is blocked in
 * every space. Read-only without `org-integrations:configure`, then from what the integration's
 * read in the working space says (`organizationBlocks`).
 */
export function OrganizationBlockToggle({
  packageId,
  organizationBlocks,
}: {
  packageId: string;
  organizationBlocks: boolean;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const canConfigure = can("org-integrations:configure");
  const settings = useOrgPackageSettings(packageId, canConfigure);
  const update = useUpdateOrgPackageSettings(packageId);
  // The organization's own read answers its holder: never a control drawn before it does.
  if (canConfigure && settings.error) return <ErrorState error={settings.error} />;
  if (canConfigure && !settings.data) return <SettingsSkeleton rows={1} />;

  const stored = settings.data?.block_user_connections ?? organizationBlocks;
  return (
    <SettingsGroup title={t("integration.clients.orgGroup")}>
      {!canConfigure && (
        <RoleLimitNotice className="mb-4">{t("packageOrg.roleLimit")}</RoleLimitNotice>
      )}
      <BlockUserConnectionsControl
        testIdPrefix="org-"
        blocked={update.isPending ? (update.variables?.block_user_connections ?? stored) : stored}
        imposed={false}
        disabled={update.isPending || !canConfigure}
        mutation={update}
        onChange={(next) => update.mutate(orgBlockBody(next))}
      />
    </SettingsGroup>
  );
}

/** Who may create a connection: everyone in the space, or the organization's administrators only. */
function BlockUserConnectionsControl({
  testIdPrefix,
  blocked,
  imposed,
  disabled,
  mutation,
  onChange,
}: {
  testIdPrefix: "" | "org-";
  blocked: boolean;
  /** The organization blocks them: shown blocked and fixed, with the reason. */
  imposed: boolean;
  disabled: boolean;
  mutation: { isPending: boolean; isSuccess: boolean; isError: boolean };
  onChange: (blocked: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const labelId = useId();
  return (
    <div
      className="grid gap-6 md:grid-cols-2"
      data-testid={`${testIdPrefix}block-user-connections-section`}
    >
      <div className="min-w-0">
        <p id={labelId} className="mb-3 text-sm font-medium">
          {t("integration.admin.creation.title")}
        </p>
        <OptionSelect
          value={blocked || imposed ? "admins" : "members"}
          disabled={disabled || imposed}
          onValueChange={(value) => onChange(value === "admins")}
          aria-labelledby={labelId}
          data-testid={`${testIdPrefix}block-user-connections-toggle`}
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
            pending={mutation.isPending}
            success={mutation.isSuccess}
            error={mutation.isError}
          />
        </div>
      </div>
    </div>
  );
}

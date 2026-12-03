// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { OptionSelect } from "@/components/app-ui/option-select";
import { RoleLimitNotice } from "../role-limit-notice";
import { SettingsGroup } from "../settings/setting-row";
import { SaveFeedback } from "../settings/save-feedback";
import { OverriddenIn, OverrideItem } from "../package-detail/organization-overrides";
import { SettingsSkeleton } from "../loading-skeletons";
import { usePermissions } from "../../hooks/use-permissions";
import {
  useOrgPackageSettings,
  useRevertToOrganization,
  useUpdateOrgPackageSettings,
} from "../../hooks/use-org-package-settings";
import { useIntegrationSpaceAction } from "./use-integration-space";
import { blockOverrides, orgBlockBody } from "../../lib/org-package-settings";

function BlockOverrideItem({ packageId, spaceId }: { packageId: string; spaceId: string }) {
  const { t } = useTranslation("settings");
  const entry = useIntegrationSpaceAction(packageId, "integrations:configure", [spaceId]);
  const reverting = useRevertToOrganization(packageId);
  return (
    <OverrideItem
      spaceId={spaceId}
      value={t("packageOrg.block.admins")}
      entry={entry}
      reverting={reverting.isPending}
      onRevert={() => reverting.mutate({ spaceId, revert: { kind: "block" } })}
    />
  );
}

/**
 * Règles de connexion at the ORGANIZATION level, in « Tous les espaces »: who may create a
 * connection in every space. A space can only ADD the restriction for itself, never lift the
 * organization's; the spaces that do are listed under the field. Read-only without
 * `org-integrations:configure`, then from what the integration's own read says
 * (`organizationBlocks`).
 */
export function OrganizationBlockSection({
  packageId,
  organizationBlocks,
}: {
  packageId: string;
  /** What the integration's read in the working space says the organization imposes. */
  organizationBlocks: boolean;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const canConfigure = can("org-integrations:configure");
  const settings = useOrgPackageSettings(packageId, canConfigure);
  const update = useUpdateOrgPackageSettings(packageId);
  if (canConfigure && settings.isLoading) return <SettingsSkeleton rows={1} />;

  const stored = canConfigure
    ? (settings.data?.block_user_connections ?? false)
    : organizationBlocks;
  // Drives the control from server state: a pending write reads the about-to-be-applied value.
  const blocked = update.isPending ? (update.variables?.block_user_connections ?? stored) : stored;
  const overriding = blockOverrides(settings.data?.overrides ?? []);

  return (
    <SettingsGroup title={t("integration.clients.orgGroup")}>
      {!canConfigure && (
        <RoleLimitNotice className="mb-4">{t("packageOrg.block.roleLimit")}</RoleLimitNotice>
      )}
      <div className="min-w-0 md:max-w-md" data-testid="org-block-user-connections-section">
        <p id="org-account-creation-label" className="mb-3 text-sm font-medium">
          {t("integration.admin.creation.title")}
        </p>
        <OptionSelect
          value={blocked ? "admins" : "members"}
          disabled={update.isPending || !canConfigure}
          onValueChange={(value) => update.mutate(orgBlockBody(value === "admins"))}
          aria-labelledby="org-account-creation-label"
          data-testid="org-block-user-connections-toggle"
          options={[
            { value: "members", label: t("packageOrg.block.members") },
            { value: "admins", label: t("packageOrg.block.admins") },
          ]}
        />
        <p className="text-muted-foreground mt-1.5 text-xs">{t("packageOrg.block.hint")}</p>
        <OverriddenIn testId="org-overrides-block" count={overriding.length}>
          {overriding.map((o) => (
            <BlockOverrideItem key={o.spaceId} packageId={packageId} spaceId={o.spaceId} />
          ))}
        </OverriddenIn>
        <div className="mt-1.5">
          <SaveFeedback
            pending={update.isPending}
            success={update.isSuccess}
            error={update.isError}
          />
        </div>
      </div>
    </SettingsGroup>
  );
}

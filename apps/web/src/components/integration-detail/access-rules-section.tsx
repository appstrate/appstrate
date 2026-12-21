// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { SaveFeedback } from "../settings/save-feedback";
import { SelectOrText } from "../settings/select-or-text";
import { levelNote } from "../settings/organization-value-note";
import { SettingsSkeleton } from "../loading-skeletons";
import { ErrorState } from "../page-states";
import { useUpdateIntegrationSettings } from "../../hooks/use-integrations";
import {
  useOrgPackageSettings,
  useSettingLevel,
  useUpdateOrgPackageSettings,
} from "../../hooks/use-org-package-settings";
import { IntegrationDefaultSection } from "./integration-default-section";
import { PinManagementSection } from "./pin-management-section";

/**
 * Configuration › Règles de connexion: who may create a connection, the permission sets proposed
 * when one is created (`scopeSets`), the default connections and the per-agent exceptions. Set by
 * a configurer.
 *
 * In « Tous les espaces » who may create a connection and the default connections are the
 * organization's (the block holds in every space, which cannot lift it; the default in every team
 * space without its own); one sentence says an agent's specific connections are set, for the
 * organization, on its page (Configuration › Connexions). `existingOnly` (no authentication
 * method left): the default and the exceptions show only what is stored, so a configurer can still
 * remove it.
 */
export function AccessRulesSection({
  packageId,
  blocked,
  blockedByOrganization,
  existingOnly = false,
  scopeSets,
}: {
  packageId: string;
  /** The working space's own block of members' own connections. */
  blocked: boolean;
  /** The organization's, which the space cannot lift. */
  blockedByOrganization: boolean;
  existingOnly?: boolean;
  scopeSets?: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const { level, canWrite } = useSettingLevel("integration");
  const atOrg = level === "organization";
  return (
    <div className="flex flex-col gap-8" data-testid="access-rules-section">
      {atOrg ? (
        <OrgBlockToggle packageId={packageId} canWrite={canWrite} />
      ) : (
        <SpaceBlockToggle packageId={packageId} blocked={blocked} imposed={blockedByOrganization} />
      )}
      {scopeSets}
      <IntegrationDefaultSection packageId={packageId} existingOnly={existingOnly} />
      {atOrg ? (
        <p className="text-muted-foreground text-sm" data-testid="agent-connections-per-agent">
          {t("integration.config.agentConnectionsInAgentSettings")}
        </p>
      ) : (
        <PinManagementSection packageId={packageId} existingOnly={existingOnly} />
      )}
    </div>
  );
}

/** The working space's own block, or the organization's it cannot lift. */
function SpaceBlockToggle({
  packageId,
  blocked,
  imposed,
}: {
  packageId: string;
  blocked: boolean;
  imposed: boolean;
}) {
  const update = useUpdateIntegrationSettings();
  // A pending write reads the about-to-be-applied value, idle the latest fetched one.
  const shown =
    update.isPending && update.variables?.params.path.packageId === packageId
      ? (update.variables.body.block_user_connections ?? blocked)
      : blocked;
  return (
    <BlockUserConnectionsField
      blocked={shown}
      imposed={imposed}
      canWrite
      mutation={update}
      onChange={(next) =>
        update.mutate({
          params: { path: { packageId } },
          body: { block_user_connections: next },
        })
      }
    />
  );
}

/**
 * The organization's block, read as text without `org-integrations:configure`. While it does not
 * block, the overrides pill holds the spaces blocking on their own.
 */
function OrgBlockToggle({ packageId, canWrite }: { packageId: string; canWrite: boolean }) {
  const { t } = useTranslation("settings");
  const update = useUpdateOrgPackageSettings(packageId, "integration");
  const settings = useOrgPackageSettings(packageId);
  if (settings.isLoading) return <SettingsSkeleton rows={1} />;
  if (settings.error) return <ErrorState error={settings.error} compact />;
  if (!settings.data) return null;
  const stored = settings.data.block_user_connections;
  const shown = update.isPending
    ? (update.variables?.body.block_user_connections ?? stored)
    : stored;
  return (
    <BlockUserConnectionsField
      blocked={shown}
      imposed={false}
      canWrite={canWrite}
      mutation={update}
      note={levelNote(t, "organization", {
        packageId,
        type: "integration",
        target: { setting: "block_user_connections" },
        // Once the organization blocks, theirs no longer counts.
        overrides: shown ? [] : settings.data.overrides.block_user_connections,
        value: shown,
        inherited: false,
        format: (value) =>
          t(value ? "integration.admin.creation.admins" : "integration.admin.creation.members"),
        summaryKey: "levelOverrides.blockedIn",
      })}
      onChange={(next) => update.set({ block_user_connections: next })}
    />
  );
}

function BlockUserConnectionsField({
  blocked,
  imposed,
  canWrite,
  mutation,
  note,
  onChange,
}: {
  blocked: boolean;
  /** The organization blocks them: the space's own choice no longer counts. */
  imposed: boolean;
  canWrite: boolean;
  /** At the organization's level, the spaces blocking on their own (`levelNote`). */
  note?: ReactNode;
  mutation: { isPending: boolean; isSuccess: boolean; isError: boolean };
  onChange: (blocked: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const options = imposed
    ? [{ value: "organization", label: t("integration.admin.creation.organization") }]
    : (["admins", "members"] as const).map((value) => ({
        value,
        label: t(`integration.admin.creation.${value}`),
      }));
  const value = imposed ? "organization" : blocked ? "admins" : "members";
  return (
    <div className="grid gap-6 md:grid-cols-2" data-testid="block-user-connections-section">
      <div className="min-w-0">
        <p id="account-creation-label" className="mb-3 text-sm font-medium">
          {t("integration.admin.creation.title")}
        </p>
        <SelectOrText
          canWrite={canWrite}
          value={value}
          disabled={imposed || mutation.isPending}
          onValueChange={(next) => onChange(next === "admins")}
          aria-labelledby="account-creation-label"
          aria-describedby={imposed ? "account-creation-imposed" : undefined}
          data-testid="block-user-connections-toggle"
          options={options}
        />
        {imposed && (
          <p id="account-creation-imposed" className="text-muted-foreground mt-1.5 text-xs">
            {t("integration.admin.creation.organizationHint")}
          </p>
        )}
        {note && (
          <div className="mt-1.5" data-testid="block-user-connections-note">
            {note}
          </div>
        )}
        {canWrite && (
          <div className="mt-1.5">
            <SaveFeedback
              pending={mutation.isPending}
              success={mutation.isSuccess}
              error={mutation.isError}
            />
          </div>
        )}
      </div>
    </div>
  );
}

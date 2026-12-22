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
import type { SpaceOverride } from "../../lib/setting-level";
import { IntegrationDefaultSection } from "./integration-default-section";
import { PinManagementSection } from "./pin-management-section";

/**
 * Configuration › Règles de connexion: who may create a connection, whether one broader than an
 * agent asks is accepted (where a scope catalog can tell), the permission sets proposed
 * when one is created (`scopeSets`), the default connections and the per-agent exceptions. Set by
 * a configurer.
 *
 * In « Tous les espaces » the two switches and the default connections are the
 * organization's (a switch on holds in every space, which cannot lift it; the default in every team
 * space without its own); one sentence says an agent's specific connections are set, for the
 * organization, on its page (Configuration › Connexions). `existingOnly` (no authentication
 * method left): the default and the exceptions show only what is stored, so a configurer can still
 * remove it.
 */
export function AccessRulesSection({
  packageId,
  blocked,
  blockedByOrganization,
  broader,
  existingOnly = false,
  scopeSets,
}: {
  packageId: string;
  /** The working space's own block of members' own connections. */
  blocked: boolean;
  /** The organization's, which the space cannot lift. */
  blockedByOrganization: boolean;
  /** The refusal of broader connections; absent where no auth has a scope catalog to judge by. */
  broader?: { refused: boolean; refusedByOrganization: boolean };
  existingOnly?: boolean;
  scopeSets?: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const { level, canWrite } = useSettingLevel("integration");
  const atOrg = level === "organization";
  return (
    <div className="flex flex-col gap-8" data-testid="access-rules-section">
      {atOrg ? (
        <OrgSwitches packageId={packageId} canWrite={canWrite} broader={!!broader} />
      ) : (
        <>
          <SpaceSwitch
            packageId={packageId}
            setting="block_user_connections"
            stored={blocked}
            imposed={blockedByOrganization}
          />
          {broader && (
            <SpaceSwitch
              packageId={packageId}
              setting="refuse_broader_connections"
              stored={broader.refused}
              imposed={broader.refusedByOrganization}
            />
          )}
        </>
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

/**
 * The two switches of an integration's connection rules, each set by the space or the
 * organization: stored as a boolean, chosen as `on` / `off`.
 */
const SWITCHES = {
  block_user_connections: {
    id: "account-creation",
    testId: "block-user-connections",
    title: "integration.admin.creation.title",
    on: { value: "admins", label: "integration.admin.creation.admins" },
    off: { value: "members", label: "integration.admin.creation.members" },
    imposed: "integration.admin.creation.organization",
    imposedHint: "integration.admin.creation.organizationHint",
    hint: null,
    summaryKey: "levelOverrides.blockedIn",
  },
  refuse_broader_connections: {
    id: "broader-connections",
    testId: "refuse-broader-connections",
    title: "integration.admin.broader.title",
    on: { value: "refused", label: "integration.admin.broader.refused" },
    off: { value: "allowed", label: "integration.admin.broader.allowed" },
    imposed: "integration.admin.broader.organization",
    imposedHint: "integration.admin.broader.organizationHint",
    hint: "integration.admin.broader.hint",
    summaryKey: "levelOverrides.refusedIn",
  },
} as const;

type Switch = keyof typeof SWITCHES;

/** The working space's own choice, or the organization's it cannot lift. */
function SpaceSwitch({
  packageId,
  setting,
  stored,
  imposed,
}: {
  packageId: string;
  setting: Switch;
  stored: boolean;
  imposed: boolean;
}) {
  const update = useUpdateIntegrationSettings();
  // A pending write reads the about-to-be-applied value, idle the latest fetched one.
  const shown =
    update.isPending && update.variables?.params.path.packageId === packageId
      ? (update.variables.body[setting] ?? stored)
      : stored;
  return (
    <SwitchField
      setting={setting}
      on={shown}
      imposed={imposed}
      canWrite
      mutation={update}
      onChange={(next) =>
        update.mutate({ params: { path: { packageId } }, body: { [setting]: next } })
      }
    />
  );
}

/** The organization's two switches, from its one settings read. */
function OrgSwitches({
  packageId,
  canWrite,
  broader,
}: {
  packageId: string;
  canWrite: boolean;
  broader: boolean;
}) {
  const settings = useOrgPackageSettings(packageId);
  if (settings.isLoading) return <SettingsSkeleton rows={broader ? 2 : 1} />;
  if (settings.error) return <ErrorState error={settings.error} compact />;
  if (!settings.data) return null;
  const { data } = settings;
  const row = (setting: Switch) => (
    <OrgSwitch
      packageId={packageId}
      setting={setting}
      stored={data[setting]}
      overrides={data.overrides[setting]}
      canWrite={canWrite}
    />
  );
  return (
    <>
      {row("block_user_connections")}
      {broader && row("refuse_broader_connections")}
    </>
  );
}

/**
 * One of the organization's switches, read as text without `org-integrations:configure`. While it
 * is off, the overrides pill holds the spaces setting it on their own.
 */
function OrgSwitch({
  packageId,
  setting,
  stored,
  overrides,
  canWrite,
}: {
  packageId: string;
  setting: Switch;
  stored: boolean;
  overrides: readonly SpaceOverride[];
  canWrite: boolean;
}) {
  const { t } = useTranslation("settings");
  const update = useUpdateOrgPackageSettings(packageId, "integration");
  const shown = update.isPending ? (update.variables?.body[setting] ?? stored) : stored;
  const { on, off, summaryKey } = SWITCHES[setting];
  return (
    <SwitchField
      setting={setting}
      on={shown}
      imposed={false}
      canWrite={canWrite}
      mutation={update}
      note={levelNote(t, "organization", {
        packageId,
        type: "integration",
        target: { setting },
        // Once the organization's is on, theirs no longer counts.
        overrides: shown ? [] : overrides,
        value: shown,
        inherited: false,
        format: (value) => t(value ? on.label : off.label),
        summaryKey,
      })}
      onChange={(next) => update.set({ [setting]: next })}
    />
  );
}

function SwitchField({
  setting,
  on,
  imposed,
  canWrite,
  mutation,
  note,
  onChange,
}: {
  setting: Switch;
  on: boolean;
  /** The organization's is on: the space's own choice no longer counts. */
  imposed: boolean;
  canWrite: boolean;
  /** At the organization's level, the spaces setting it on their own (`levelNote`). */
  note?: ReactNode;
  mutation: { isPending: boolean; isSuccess: boolean; isError: boolean };
  onChange: (on: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const config = SWITCHES[setting];
  const { id, testId, hint } = config;
  const options = imposed
    ? [{ value: "organization", label: t(config.imposed) }]
    : [config.on, config.off].map((o) => ({ value: o.value, label: t(o.label) }));
  const value = imposed ? "organization" : on ? config.on.value : config.off.value;
  const describedBy = [hint && `${id}-hint`, imposed && `${id}-imposed`].filter(Boolean).join(" ");
  return (
    <div className="grid gap-6 md:grid-cols-2" data-testid={`${testId}-section`}>
      <div className="min-w-0">
        <p id={`${id}-label`} className="mb-3 text-sm font-medium">
          {t(config.title)}
        </p>
        <SelectOrText
          canWrite={canWrite}
          value={value}
          disabled={imposed || mutation.isPending}
          onValueChange={(next) => onChange(next === config.on.value)}
          aria-labelledby={`${id}-label`}
          aria-describedby={describedBy || undefined}
          data-testid={`${testId}-toggle`}
          options={options}
        />
        {hint && (
          <p id={`${id}-hint`} className="text-muted-foreground mt-1.5 text-xs">
            {t(hint)}
          </p>
        )}
        {imposed && (
          <p id={`${id}-imposed`} className="text-muted-foreground mt-1.5 text-xs">
            {t(config.imposedHint)}
          </p>
        )}
        {note && (
          <div className="mt-1.5" data-testid={`${testId}-note`}>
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

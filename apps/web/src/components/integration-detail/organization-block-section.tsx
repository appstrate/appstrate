// SPDX-License-Identifier: Apache-2.0

import { useId } from "react";
import { useTranslation } from "react-i18next";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@appstrate/ui/components/field";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { RoleLimitNotice } from "../role-limit-notice";
import { SettingsGroup } from "../settings/setting-row";
import { SaveFeedback } from "../settings/save-feedback";
import { OverriddenIn, OverrideItem } from "../package-detail/organization-overrides";
import { SettingsSkeleton } from "../loading-skeletons";
import { ErrorState } from "../page-states";
import { usePermissions } from "../../hooks/use-permissions";
import {
  useOrgPackageSettings,
  useUpdateOrgPackageSettings,
} from "../../hooks/use-org-package-settings";
import { blockOverrides, orgBlockBody } from "../../lib/org-package-settings";

/** The two rules, and their wording. */
const BLOCK_MODES = [
  {
    value: "each-space",
    label: "packageOrg.block.eachSpace",
    hint: "packageOrg.block.eachSpaceHint",
  },
  {
    value: "everywhere",
    label: "packageOrg.block.everywhere",
    hint: "packageOrg.block.everywhereHint",
  },
] as const;

/**
 * Members' personal connections at the ORGANIZATION level, in « Tous les espaces »: « Chaque espace
 * décide » (allowed, a space may block them for itself) or « Bloquées partout » (no space can allow
 * them again). The spaces that block them by themselves fold under the choice. Read-only without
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
  const idPrefix = useId();
  const { can } = usePermissions();
  const canConfigure = can("org-integrations:configure");
  const settings = useOrgPackageSettings(packageId, canConfigure);
  const update = useUpdateOrgPackageSettings(packageId);
  // The organization's own read answers its holder: never a control drawn before it does.
  if (canConfigure && settings.error) return <ErrorState error={settings.error} />;
  if (canConfigure && !settings.data) return <SettingsSkeleton rows={2} />;

  const stored = settings.data?.block_user_connections ?? organizationBlocks;
  // Drives the control from server state: a pending write reads the about-to-be-applied value.
  const blocked = update.isPending ? (update.variables?.block_user_connections ?? stored) : stored;
  const overriding = blockOverrides(settings.data?.overrides ?? []);
  const disabled = update.isPending || !canConfigure;

  return (
    <SettingsGroup title={t("integration.clients.orgGroup")}>
      {!canConfigure && (
        <RoleLimitNotice className="mb-4">{t("packageOrg.roleLimit")}</RoleLimitNotice>
      )}
      <div className="min-w-0 md:max-w-md" data-testid="org-block-user-connections-section">
        <FieldSet className="gap-3" disabled={disabled}>
          <FieldLegend variant="label" className="mb-0">
            {t("packageOrg.block.title")}
          </FieldLegend>
          <RadioGroup
            value={blocked ? "everywhere" : "each-space"}
            disabled={disabled}
            data-testid="org-block-user-connections-toggle"
            onValueChange={(next) => update.mutate(orgBlockBody(next === "everywhere"))}
          >
            {BLOCK_MODES.map((mode) => (
              <Field key={mode.value} orientation="horizontal" className="items-start">
                <RadioGroupItem
                  value={mode.value}
                  id={`${idPrefix}-${mode.value}`}
                  className="mt-1 shrink-0"
                  data-testid={`org-block-mode-${mode.value}`}
                />
                <FieldContent>
                  <FieldLabel htmlFor={`${idPrefix}-${mode.value}`} className="text-foreground">
                    {t(mode.label)}
                  </FieldLabel>
                  <FieldDescription>{t(mode.hint)}</FieldDescription>
                </FieldContent>
              </Field>
            ))}
          </RadioGroup>
        </FieldSet>
        <div className="mt-3">
          <OverriddenIn
            testId="org-overrides-block"
            count={overriding.length}
            summary={t("packageOrg.block.overridden", { count: overriding.length })}
          >
            {overriding.map((o) => (
              <OverrideItem
                key={o.spaceId}
                packageId={packageId}
                spaceId={o.spaceId}
                revert={{ kind: "block" }}
              />
            ))}
          </OverriddenIn>
        </div>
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

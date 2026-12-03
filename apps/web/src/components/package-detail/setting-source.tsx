// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import type { SettingSourceState } from "../../lib/org-package-settings";

/**
 * Under a space's setting, where its value comes from (`settingSource`): « Hérité de
 * l’organisation : X », or « Propre à cet espace », the organization's value when it sets one, and
 * « Revenir à l’héritage » (`onRevert`, through the section's own save). Nothing when neither level
 * sets anything. A select passes only the `own` state: its inherit option already names the
 * inherited value.
 */
export function SettingSource({
  state,
  organizationValue,
  onRevert,
  disabled = false,
  testId,
}: {
  state: SettingSourceState;
  /** What the organization sets, as shown; `null` when it sets nothing. */
  organizationValue: string | null;
  onRevert: () => void;
  disabled?: boolean;
  testId: string;
}) {
  const { t } = useTranslation("settings");
  if (state === null) return null;
  return (
    <span
      className="text-muted-foreground inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
      data-testid={testId}
      data-source={state}
    >
      {state === "inherited" ? (
        <span>{t("packageOrg.source.inherited", { value: organizationValue })}</span>
      ) : (
        <>
          <span className="text-foreground">{t("packageOrg.source.own")}</span>
          {organizationValue !== null && (
            <span>{t("packageOrg.source.organization", { value: organizationValue })}</span>
          )}
          <Button
            type="button"
            variant="link"
            className="desktop-pointer:h-8 h-11 p-0 text-xs"
            disabled={disabled}
            onClick={onRevert}
          >
            {t("packageOrg.source.revert")}
          </Button>
        </>
      )}
    </span>
  );
}

// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";

/**
 * Under a setting a space sets itself: the organization's value (`organizationValueNote`), then
 * « Rétablir », which does what picking the inherit option does. No « Rétablir » without
 * `onReset` (the caller may not write).
 */
export function OrganizationValueNote({
  text,
  onReset,
  disabled,
}: {
  text: string;
  onReset?: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("settings");
  return (
    <span data-testid="organization-value-note">
      {text}
      {onReset && (
        <>
          {" · "}
          <button
            type="button"
            className="text-foreground focus-visible:ring-ring rounded-sm font-medium underline-offset-2 outline-none hover:underline focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50"
            disabled={disabled}
            onClick={onReset}
            data-testid="organization-value-reset"
          >
            {t("levelOverrides.reset")}
          </button>
        </>
      )}
    </span>
  );
}

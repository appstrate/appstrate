// SPDX-License-Identifier: Apache-2.0

import { useId } from "react";
import { useTranslation } from "react-i18next";
import {
  setActivityAutoOpenEnabled,
  useActivityAutoOpenEnabled,
} from "@appstrate/ui/transcript/activity-auto-open";
import { Label } from "@appstrate/ui/components/label";
import { Switch } from "@appstrate/ui/components/switch";
import { OptionSelect } from "@/components/app-ui/option-select";
import { useTheme } from "../../stores/theme-store";
import { useUpdateLanguage } from "../../hooks/use-profile";
import { SettingsGroup, SettingRow } from "../../components/settings/setting-row";
import { SaveFeedback } from "../../components/settings/save-feedback";

/**
 * Following the work as it happens, in the chat and in a run alike: a preference of this user on
 * this device (`stores/activity-auto-open-store.ts` binds the user).
 */
function ActivitySetting() {
  const { t } = useTranslation("settings");
  const id = useId();
  const enabled = useActivityAutoOpenEnabled();
  return (
    <SettingsGroup title={t("account.activity")}>
      <SettingRow
        variant="toggle"
        label={
          <Label htmlFor={id} className="cursor-pointer">
            {t("account.activityAutoOpen")}
          </Label>
        }
        description={t("account.activityAutoOpenDescription")}
      >
        <Switch id={id} checked={enabled} onCheckedChange={setActivityAutoOpenEnabled} />
      </SettingRow>
    </SettingsGroup>
  );
}

export function AccountAppearancePage() {
  const { t, i18n } = useTranslation(["settings", "common"]);
  const { theme, setTheme } = useTheme();
  const updateLanguage = useUpdateLanguage();

  return (
    <>
      <SettingsGroup title={t("account.interface")}>
        <SettingRow variant="field" label={t("common:userMenu.theme")}>
          {(labelId) => (
            <OptionSelect
              value={theme}
              onValueChange={(v) => setTheme(v as "light" | "dark" | "system")}
              aria-labelledby={labelId}
              options={[
                { value: "light", label: t("common:userMenu.themeLight") },
                { value: "dark", label: t("common:userMenu.themeDark") },
                { value: "system", label: t("common:userMenu.themeSystem") },
              ]}
            />
          )}
        </SettingRow>

        <SettingRow
          variant="field"
          label={t("account.language")}
          status={
            <SaveFeedback
              pending={updateLanguage.isPending}
              success={updateLanguage.isSuccess}
              error={updateLanguage.isError}
            />
          }
        >
          {(labelId) => (
            <OptionSelect
              value={i18n.language}
              onValueChange={(lng) =>
                updateLanguage.mutate({ body: { language: lng as "fr" | "en" } })
              }
              disabled={updateLanguage.isPending}
              aria-labelledby={labelId}
              options={[
                { value: "fr", label: t("account.langFr") },
                { value: "en", label: t("account.langEn") },
              ]}
            />
          )}
        </SettingRow>
      </SettingsGroup>
      <ActivitySetting />
    </>
  );
}

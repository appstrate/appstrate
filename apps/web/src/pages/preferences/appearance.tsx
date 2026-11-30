// SPDX-License-Identifier: Apache-2.0

import { useId, useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  bindChatPreferencesUser,
  setActivityAutoOpenEnabled,
  useActivityAutoOpenEnabled,
} from "@appstrate/module-chat/preferences";
import { Label } from "@appstrate/ui/components/label";
import { Switch } from "@appstrate/ui/components/switch";
import { OptionSelect } from "@/components/app-ui/option-select";
import { useTheme } from "../../stores/theme-store";
import { useUpdateLanguage } from "../../hooks/use-profile";
import { SettingsGroup, SettingRow } from "../../components/settings/setting-row";
import { SaveFeedback } from "../../components/settings/save-feedback";
import { useAppConfig } from "../../hooks/use-app-config";
import { useAuth } from "../../hooks/use-auth";

/**
 * Following the turn's activity in the chat: a preference of this user on this device, so it is
 * bound here too, the dialog opening over pages that do not mount the chat.
 */
function ChatActivitySetting() {
  const { t } = useTranslation("settings");
  const id = useId();
  const { user } = useAuth();
  const userId = user?.id ?? null;
  useLayoutEffect(() => bindChatPreferencesUser(userId), [userId]);
  const enabled = useActivityAutoOpenEnabled();
  return (
    <SettingsGroup title={t("preferences.chat")}>
      <SettingRow
        variant="toggle"
        label={
          <Label htmlFor={id} className="cursor-pointer">
            {t("preferences.activityAutoOpen")}
          </Label>
        }
        description={t("preferences.activityAutoOpenDescription")}
      >
        <Switch id={id} checked={enabled} onCheckedChange={setActivityAutoOpenEnabled} />
      </SettingRow>
    </SettingsGroup>
  );
}

export function PreferencesAppearancePage() {
  const { t, i18n } = useTranslation(["settings", "common"]);
  const { theme, setTheme } = useTheme();
  const updateLanguage = useUpdateLanguage();
  const { features } = useAppConfig();

  return (
    <>
      <SettingsGroup title={t("preferences.interface")}>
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
          label={t("preferences.language")}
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
                { value: "fr", label: t("preferences.langFr") },
                { value: "en", label: t("preferences.langEn") },
              ]}
            />
          )}
        </SettingRow>
      </SettingsGroup>
      {features.chat ? <ChatActivitySetting /> : null}
    </>
  );
}

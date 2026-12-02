// SPDX-License-Identifier: Apache-2.0

import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { socialAuthErrorKey } from "../lib/social-auth-error";

/** The refusal a failed social sign-in or link sent this page back with, translated; `null` when none. */
export function useSocialAuthError(): string | null {
  const { t } = useTranslation("settings");
  const key = socialAuthErrorKey(useLocation().search);
  return key ? t(key) : null;
}

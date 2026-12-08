// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";

/** « Ici »: marks the space the app is acting in, wherever spaces are listed side by side. */
export function HereBadge() {
  const { t } = useTranslation("settings");
  return (
    <span className="bg-primary/15 text-primary rounded px-1 text-[10px] leading-4 font-medium">
      {t("reach.here")}
    </span>
  );
}

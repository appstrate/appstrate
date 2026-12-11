// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import type { SettingLevel } from "../../lib/setting-level";
import { isInherited } from "../package-detail/pin-row-actions";
import type { EditorPin } from "./use-pin-editor";

/** « Hérité de l’organisation » beside a pin the editor's level inherits; nothing otherwise. */
export function InheritedPinBadge({
  pin,
  level,
  testKey,
}: {
  pin: EditorPin | undefined;
  level: SettingLevel;
  testKey: string;
}) {
  const { t } = useTranslation("settings");
  if (!pin || !isInherited(pin, level)) return null;
  return (
    <Badge variant="secondary" className="shrink-0" data-testid={`pin-inherited-${testKey}`}>
      {t("integration.admin.pinManagement.inherited")}
    </Badge>
  );
}

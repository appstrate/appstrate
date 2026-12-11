// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";

/** « Hérité de l’organisation », beside a connection setting a team space inherits. */
export function InheritedBadge({ testId }: { testId: string }) {
  const { t } = useTranslation("settings");
  return (
    <Badge variant="secondary" className="shrink-0" data-testid={testId}>
      {t("integration.admin.pinManagement.inherited")}
    </Badge>
  );
}

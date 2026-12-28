// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";

/** « Requise », beside an integration its agent does not start without. */
export function RequiredBadge({ testId }: { testId: string }) {
  const { t } = useTranslation("agents");
  return (
    <Badge variant="secondary" className="shrink-0 text-[0.6rem]" data-testid={testId}>
      {t("detail.integrationRequiredBadge")}
    </Badge>
  );
}

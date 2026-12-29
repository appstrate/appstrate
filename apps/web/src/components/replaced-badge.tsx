// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { ArrowRightLeft } from "lucide-react";
import { MetaBadge } from "./status-badge";

/** Says that an integration's publisher recommends another in its place, named on hover. `compact`: its icon alone where the table is narrow. */
export function ReplacedBadge({
  replacedBy,
  compact = false,
}: {
  replacedBy: string | null | undefined;
  compact?: boolean;
}) {
  const { t } = useTranslation("agents");
  if (!replacedBy) return null;
  return (
    <MetaBadge
      label={t("list.badgeReplaced")}
      title={t("list.badgeReplacedTitle", { id: replacedBy })}
      narrowIcon={compact ? ArrowRightLeft : undefined}
    />
  );
}

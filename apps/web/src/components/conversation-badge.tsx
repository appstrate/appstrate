// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import { MetaBadge } from "./status-badge";

/** Says that an agent is made to be talked to. `compact`: its icon alone where the table is narrow. */
export function ConversationBadge({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation("agents");
  const label = t("list.badgeConversation");
  return (
    <>
      {compact && (
        <MessageSquare
          className="text-muted-foreground size-3.5 shrink-0 @lg/table:hidden"
          role="img"
          aria-label={label}
        />
      )}
      <MetaBadge label={label} className={compact ? "hidden @lg/table:inline" : undefined} />
    </>
  );
}

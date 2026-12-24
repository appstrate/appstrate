// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import type { AgentInteractionMode } from "@appstrate/core/validation";
import { MetaBadge } from "./status-badge";

/** The mark of an agent made to be talked to. `compact`: its icon alone where the table is narrow. */
export function ConversationBadge({
  mode,
  compact = false,
}: {
  mode: AgentInteractionMode | null | undefined;
  compact?: boolean;
}) {
  const { t } = useTranslation("agents");
  if (mode !== "conversation") return null;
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

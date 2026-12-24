// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import type { AgentInteractionMode } from "@appstrate/core/validation";
import { MetaBadge } from "./status-badge";

/**
 * « Conversation », on an agent made to be talked to; nothing on another. `compact`: its icon alone
 * until the container reaches 32rem (`@lg`), so a narrow table keeps its room for the name.
 */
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

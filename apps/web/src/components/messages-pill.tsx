// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import type { ConversationSummary } from "@appstrate/shared-types";
import { describeMessages } from "../lib/run-conversation";
import { RunCountPill } from "./run-count-pill";

/** How many messages the conversation a line stands for holds (`heldConversation`); nothing without one. */
export function MessagesPill({
  conversation,
  compact = false,
}: {
  conversation: ConversationSummary | null;
  /** Its number alone until its container reaches 20rem, its words whole from 32rem. */
  compact?: boolean;
}) {
  const { t } = useTranslation("agents");
  if (!conversation) return null;
  const words = describeMessages(conversation, t);
  return (
    <RunCountPill
      icon={MessageSquare}
      counts={conversation}
      words={words}
      total={words.whole}
      beside={compact ? "long" : undefined}
    />
  );
}

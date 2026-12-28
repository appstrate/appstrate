// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import type { ConversationSummary } from "@appstrate/shared-types";
import { describeMessages } from "../lib/run-conversation";
import { RunCountPill } from "./run-count-pill";

/** How many messages the conversation a line stands for holds (`heldConversation`); nothing without one. */
export function MessagesPill({ conversation }: { conversation: ConversationSummary | null }) {
  const { t } = useTranslation("agents");
  if (!conversation) return null;
  const words = describeMessages(conversation, t);
  return (
    <RunCountPill
      icon={MessageSquare}
      counts={conversation}
      words={words}
      total={words.whole}
      beside="long"
    />
  );
}

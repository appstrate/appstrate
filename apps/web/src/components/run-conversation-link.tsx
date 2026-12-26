// SPDX-License-Identifier: Apache-2.0

import { MessageSquare } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useConversationPageLink } from "../hooks/use-run-page-href";
import { isConversationLine, type ConversationLine } from "../lib/run-conversation";
import { RunLine } from "./run-line";

/**
 * The conversation a run is a message of, opened on that run: in the head of its page, and on a row
 * that opens that page. A sub-run's row says it only of a run that continues another.
 */
export function RunConversationLink({
  run,
  name,
}: {
  run: Pick<EnrichedRun, "id" | "spaceId" | "conversation_id" | "message_session_id"> &
    ConversationLine;
  /** In a list, the listed run (`runReference`): its link is raised over the row's. */
  name?: string;
}) {
  const { t } = useTranslation("agents");
  const href = useConversationPageLink()(run);
  const inOne = isConversationLine(run) || run.conversation_id || run.message_session_id;
  if (!href || !inOne) return null;
  return (
    <RunLine
      href={href}
      icon={MessageSquare}
      label={t("run.conversation.title")}
      subject={name}
      className={
        name &&
        "focus-visible:outline-ring relative z-10 -my-1 rounded-sm py-1 hover:underline focus-visible:outline-2"
      }
    />
  );
}

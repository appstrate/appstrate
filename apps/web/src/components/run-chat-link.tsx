// SPDX-License-Identifier: Apache-2.0

import { MessageSquare } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useChatPath } from "../hooks/use-scope";
import { RunLine } from "./run-line";

/** The chat a run is a message of; nothing for any other run. */
export function RunChatLink({
  run,
  name,
}: {
  run: Pick<EnrichedRun, "message_session_id">;
  /** In a list, the listed run (`runReference`): its link is raised over the row's. */
  name?: string;
}) {
  const { t } = useTranslation("agents");
  const chat = useChatPath();
  if (!run.message_session_id) return null;
  return (
    <RunLine
      href={chat(run.message_session_id, "all")}
      icon={MessageSquare}
      label={t("run.question.openConversation")}
      subject={name}
      className={
        name &&
        "focus-visible:outline-ring relative z-10 -my-1 rounded-sm py-1 hover:underline focus-visible:outline-2"
      }
    />
  );
}

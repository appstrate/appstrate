// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import { useStore } from "zustand";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useChatPath } from "../../hooks/use-scope";
import { isAtRest, isOwnExchange } from "../../lib/exchange-message";
import { authStore } from "../../stores/auth-store";
import { AgentQuestion } from "../agent-question/agent-question";
import { RunLine } from "../run-line";
import { MessageBox } from "./message-box";

/**
 * What the reader may add after the last message shown of an exchange: an answer to the question it
 * ended on, else a message, else the way to the conversation that holds it. `run`: that message's
 * run, `undefined` until it is read; meanwhile what is being written stays on the one before.
 */
export function ExchangeEnd({
  run,
  agentName,
}: {
  run: EnrichedRun | undefined;
  agentName: string;
}) {
  const { t } = useTranslation("agents");
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const chat = useChatPath();
  const [held, setHeld] = useState(run);
  if (run && run !== held) setHeld(run);
  const last = run ?? held;
  const conversationId =
    last && last.userId === viewerId && !last.can_reply && isAtRest(last)
      ? (last.message_session_id ?? last.origin_chat_session_id)
      : null;
  return (
    <div className="flex flex-col">
      <AgentQuestion run={run} className="not-empty:mb-4" />
      {last && isOwnExchange(last, viewerId) && (
        <MessageBox run={last} current={last === run} agentName={agentName} />
      )}
      {conversationId && (
        <RunLine
          href={chat(conversationId, "all")}
          icon={MessageSquare}
          label={t("run.question.openConversation")}
        />
      )}
    </div>
  );
}

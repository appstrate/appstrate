// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { directiveSegments } from "@appstrate/shared-types/chat/directives";
import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import { ConnectedLine } from "@appstrate/ui/transcript/connected-line";
import { ReferencedText } from "@appstrate/ui/transcript/referenced-text";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { UserBubble, UserTurnFiles } from "@appstrate/ui/transcript/turn";
import { usePromptedAgent } from "../../hooks/use-prompted-agent";
import type { OpenFile } from "../side-panel/file-page";
import { SentFile } from "./message-files";

/** A message of the chat, off its transcript's `user` entry: what the chat draws of it. */
export function SentMessage({
  sessionId,
  parts,
  onOpenFile,
}: {
  /** Its conversation. */
  sessionId: string;
  parts: readonly UserPart[];
  onOpenFile: OpenFile | undefined;
}) {
  const { t } = useTranslation("chat");
  const resumed = parts.find((part) => part.type === "integration_resumed");
  if (resumed) {
    const name =
      resumed.name || resumed.packageId?.split("/").pop() || t("connect.integrationName");
    return (
      // The words beside it are its card's, not the person's.
      <ConnectedLine icon={resumed.icon}>{t("connect.resumed", { name })}</ConnectedLine>
    );
  }
  const files = parts.filter((part) => part.type === "file");
  const words = parts.filter((part) => part.type === "text" || part.type === "agent_answer");
  return (
    <>
      {files.length > 0 && (
        <UserTurnFiles>
          {files.map((file, index) => (
            <SentFile key={index} file={file} onOpen={onOpenFile} />
          ))}
        </UserTurnFiles>
      )}
      {words.length > 0 && (
        <UserBubble>
          {words.map((part, index) =>
            part.type === "text" ? (
              <ReferencedText
                key={index}
                segments={directiveSegments(part.content)}
                renderAgentIcon={({ id, label }) => (
                  <PromptedAgentIcon promptName={id} sessionId={sessionId} label={label} />
                )}
              />
            ) : (
              <GivenAnswer key={index} questions={part.questions} outcome={part.reply} />
            ),
          )}
        </UserBubble>
      )}
    </>
  );
}

function PromptedAgentIcon({
  promptName,
  sessionId,
  label,
}: {
  promptName: string;
  sessionId: string;
  label: string;
}) {
  const agent = usePromptedAgent(promptName, sessionId);
  return <AgentIcon agent={agent} label={label} className="size-full" />;
}

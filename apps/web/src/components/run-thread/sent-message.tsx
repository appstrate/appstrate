// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CheckIcon } from "lucide-react";
import { AGENT_DIRECTIVE, directiveSegments } from "@appstrate/shared-types/chat/directives";
import { IntegrationIcon } from "@appstrate/ui/components/integration-icon";
import { ReferenceChip } from "@appstrate/ui/components/reference-chip";
import { ActivityLabel, ActivityLine } from "@appstrate/ui/transcript/activity-line";
import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { UserBubble, UserTurnFiles } from "@appstrate/ui/transcript/turn";
import type { OpenFile } from "../side-panel/file-page";
import { SentFile } from "./message-files";

/** A message of the chat, off its transcript's `user` entry: what the chat draws of it. */
export function SentMessage({
  parts,
  onOpenFile,
}: {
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
      <ActivityLine lead={<IntegrationIcon src={resumed.icon} className="size-4" />}>
        <ActivityLabel className="text-foreground">{t("connect.resumed", { name })}</ActivityLabel>
        <CheckIcon aria-hidden className="text-primary size-3.5 shrink-0" />
      </ActivityLine>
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
              <SentText key={index} text={part.content} />
            ) : (
              <GivenAnswer key={index} questions={part.questions} outcome={part.reply} />
            ),
          )}
        </UserBubble>
      )}
    </>
  );
}

/** A text, the skills and the agent it names as chips. */
function SentText({ text }: { text: string }) {
  return directiveSegments(text).map((segment, index) =>
    segment.kind === "text" ? (
      segment.text
    ) : (
      <ReferenceChip
        key={index}
        label={segment.label}
        icon={
          segment.type === AGENT_DIRECTIVE ? (
            <AgentIcon agent={undefined} label={segment.label} className="size-full" />
          ) : undefined
        }
      />
    ),
  );
}

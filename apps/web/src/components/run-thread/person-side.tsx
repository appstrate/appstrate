// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { QuestionOutcome } from "@appstrate/core/question";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { UserBubble } from "@appstrate/ui/transcript/turn";
import { UserTurnSkeleton } from "@appstrate/ui/transcript/turn-skeleton";
import type { useFiles } from "../../hooks/use-files";
import { useGivenAnswerFacts } from "../../hooks/use-given-answer";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { roleRefusalText, RUN_INPUT_READ } from "../../lib/role-refusal";
import { runOpening } from "../../lib/run-said";
import type { OpenFile } from "../side-panel/file-page";
import { GivenFiles } from "./message-files";
import { SentMessage } from "./sent-message";

/**
 * What the person said to launch `run`, its detail (`runOpening`): the answer it opens on, the files
 * they gave, their words. Nothing of its other parameters, which its Trace holds. A chat message's
 * run has no input: its transcript says it (`sent`), when a person wrote it.
 */
export function PersonSide({
  run,
  sent,
  answer,
  files,
  onOpenFile,
}: {
  run: EnrichedRun;
  /** What its transcript's `user` entry holds, for a chat message's. */
  sent: readonly UserPart[] | undefined;
  /** The answer it opens on. */
  answer: QuestionOutcome | undefined;
  files: ReturnType<typeof useFiles>;
  /** Left out where the run's page does not open. */
  onOpenFile: OpenFile | undefined;
}) {
  const { t } = useTranslation("agents");
  const { reply, said, fields } = runOpening(run, answer);
  const given = useGivenAnswerFacts(run, !!reply);
  const refusal = useRoleRefusal(run.spaceId, RUN_INPUT_READ, run.message_withheld);

  if (reply && given.loading) return <UserTurnSkeleton width="w-2/5" />;
  return (
    <>
      {reply && (
        <UserBubble>
          <GivenAnswer questions={given.questions} outcome={reply} />
        </UserBubble>
      )}
      {reply && given.note && <Note>{given.note}</Note>}
      {sent && run.message_session_id !== null && (
        <SentMessage sessionId={run.message_session_id} parts={sent} onOpenFile={onOpenFile} />
      )}
      <GivenFiles
        spaceId={run.spaceId}
        sent={said?.files ?? []}
        fields={fields}
        query={files}
        onOpen={onOpenFile}
      />
      {said?.text && <UserBubble>{said.text}</UserBubble>}
      {said?.expired && (
        <UserBubble>
          <span className="text-muted-foreground">{t("run.thread.expired")}</span>
        </UserBubble>
      )}
      {run.message_withheld && (
        <Note>
          {roleRefusalText(
            t,
            // Beside a message that is read, what is withheld is the history before it.
            run.message
              ? "agents:run.thread.reportedNoAccess"
              : "agents:run.thread.messageNoAccess",
            refusal,
          )}
        </Note>
      )}
    </>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-1 max-w-[80%] text-right text-xs">{children}</p>;
}

// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { QuestionOutcome } from "@appstrate/core/question";
import { extractFileIds } from "@appstrate/core/file-uri";
import { asRecord } from "@appstrate/core/safe-json";
import { FileChip } from "@appstrate/ui/components/file-chip";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { UserBubble, UserTurnFiles } from "@appstrate/ui/transcript/turn";
import { UserTurnSkeleton } from "@appstrate/ui/transcript/turn-skeleton";
import type { useFiles } from "../../hooks/use-files";
import { useGivenAnswerFacts } from "../../hooks/use-given-answer";
import { usePermissions } from "../../hooks/use-permissions";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { roleRefusalText, RUN_INPUT_READ } from "../../lib/role-refusal";
import { runInputWithheld } from "../../lib/run-external-tools";
import { runSaid } from "../../lib/run-said";
import type { OpenFile } from "../side-panel/file-page";
import { MessageFiles } from "./message-files";
import { SentMessage } from "./sent-message";

/**
 * What the person said to launch `run`, its detail: their words (`runSaid`) and their files, or the
 * answer it opens on. Nothing to an agent that names no field for words: the Trace holds its input.
 * A chat message's run has no input: its transcript says it (`sent`), when a person wrote it.
 */
export function PersonSide({
  run,
  sent,
  answer,
  files,
  saysRefusal,
  onWithheld,
  onOpenFile,
}: {
  run: EnrichedRun;
  /** What its transcript's `user` entry holds, for a chat message's. */
  sent: readonly UserPart[] | undefined;
  /** The answer it opens on. */
  answer: QuestionOutcome | undefined;
  files: ReturnType<typeof useFiles>;
  /** Whether to say here that the reader's role does not show the words; else nothing stands for them. */
  saysRefusal: boolean;
  /** Told whether the words are there and not shown to the reader. */
  onWithheld: (runId: string, withheld: boolean) => void;
  /** Left out where the run's page does not open. */
  onOpenFile: OpenFile | undefined;
}) {
  const { t } = useTranslation("agents");
  const canReadAgent = usePermissions().can("agents:read");
  // Its message is what was said.
  const reply = answer && !("in_message" in answer) ? answer : undefined;
  const ofChat = run.message_session_id !== null;
  // An inline run that answers keeps the prompt of the one that asked, which nobody said again.
  const said = ofChat || (reply && run.package_ephemeral) ? null : runSaid(run);
  const given = useGivenAnswerFacts(run, !!reply);
  const field = run.message_field;
  const withheld =
    !ofChat &&
    !reply &&
    field !== null &&
    runInputWithheld(run, canReadAgent) &&
    !(field in asRecord(run.input));
  // Before the part is painted: the note comes with it.
  useLayoutEffect(() => onWithheld(run.id, withheld), [onWithheld, run.id, withheld]);
  const refused = withheld && saysRefusal;
  const refusal = useRoleRefusal(run.spaceId, RUN_INPUT_READ, refused);
  const inlineFileNames = said?.inlineFileNames ?? [];

  if (reply && given.loading) return <UserTurnSkeleton width="w-2/5" />;
  return (
    <>
      {said && (run.file_counts.input > 0 || inlineFileNames.length > 0) && (
        <UserTurnFiles>
          <MessageFiles
            runId={run.id}
            direction="input"
            count={run.file_counts.input}
            order={extractFileIds(run.input)}
            query={files}
            onOpen={onOpenFile}
          />
          {inlineFileNames.map((name, index) => (
            <FileChip key={index} name={name} title={name} />
          ))}
        </UserTurnFiles>
      )}
      {reply && (
        <UserBubble>
          <GivenAnswer questions={given.questions} outcome={reply} />
        </UserBubble>
      )}
      {reply && given.note && <Note>{given.note}</Note>}
      {sent && run.message_session_id !== null && (
        <SentMessage sessionId={run.message_session_id} parts={sent} onOpenFile={onOpenFile} />
      )}
      {said?.text && <UserBubble>{said.text}</UserBubble>}
      {said?.expired && (
        <UserBubble>
          <span className="text-muted-foreground">{t("run.thread.expired")}</span>
        </UserBubble>
      )}
      {refused && <Note>{roleRefusalText(t, "agents:run.snapshotInputNoAccess", refusal)}</Note>}
    </>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-1 max-w-[80%] text-right text-xs">{children}</p>;
}

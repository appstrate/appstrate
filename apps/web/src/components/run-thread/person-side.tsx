// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { QuestionOutcome } from "@appstrate/core/question";
import { extractFileIds } from "@appstrate/core/file-uri";
import { asRecord } from "@appstrate/core/safe-json";
import { FileChip } from "@appstrate/ui/components/file-chip";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import { InputLine, UserBubble, UserTurnFiles } from "@appstrate/ui/transcript/turn";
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

/**
 * What the person gave to launch `run`, its detail: their words (`runSaid`), or, to an agent that
 * names no field for them, a line opening its input. Nothing when they gave nothing.
 */
export function PersonSide({
  run,
  answer,
  files,
  saysRefusal,
  onOpenInput,
  onOpenFile,
}: {
  run: EnrichedRun;
  /** The answer it opens on. */
  answer: QuestionOutcome | undefined;
  files: ReturnType<typeof useFiles>;
  /** Whether what the reader's role does not show is said to be; else nothing stands for it. */
  saysRefusal: boolean;
  /** Both left out where the run's page does not open. */
  onOpenInput: (() => void) | undefined;
  onOpenFile: OpenFile | undefined;
}) {
  const { t } = useTranslation("agents");
  const canReadAgent = usePermissions().can("agents:read");
  // Its message is what was said.
  const reply = answer && !("in_message" in answer) ? answer : undefined;
  // An inline run that answers keeps the prompt of the one that asked, which nobody said again.
  const said = reply && run.package_ephemeral ? null : runSaid(run, canReadAgent);
  const given = useGivenAnswerFacts(run, !!reply);
  const wordless = run.message_field === null && !run.package_ephemeral;
  const withheld = runInputWithheld(run, canReadAgent) && saysRefusal && !reply;
  const refusal = useRoleRefusal(run.spaceId, RUN_INPUT_READ, withheld);
  const inlineFileNames = said?.inlineFileNames ?? [];
  const inputCount = wordless ? Object.keys(asRecord(run.input)).length : 0;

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
      {said?.text && <UserBubble>{said.text}</UserBubble>}
      {said?.gone === "expired" && (
        <UserBubble>
          <span className="text-muted-foreground">{t("run.thread.expired")}</span>
        </UserBubble>
      )}
      {inputCount > 0 && (
        <InputLine label={t("run.thread.input", { count: inputCount })} onOpen={onOpenInput} />
      )}
      {withheld && <Note>{roleRefusalText(t, "agents:run.snapshotInputNoAccess", refusal)}</Note>}
    </>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-1 max-w-[80%] text-right text-xs">{children}</p>;
}

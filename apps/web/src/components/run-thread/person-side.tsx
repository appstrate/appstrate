// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { QuestionOutcome } from "@appstrate/core/question";
import { extractFileIds } from "@appstrate/core/file-uri";
import { FileChip } from "@appstrate/ui/components/file-chip";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import { UserBubble, UserTurnFiles } from "@appstrate/ui/transcript/turn";
import { UserTurnSkeleton } from "@appstrate/ui/transcript/turn-skeleton";
import type { useFiles } from "../../hooks/use-files";
import { useGivenAnswerFacts } from "../../hooks/use-given-answer";
import { usePermissions } from "../../hooks/use-permissions";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { roleRefusalText, RUN_INPUT_READ } from "../../lib/role-refusal";
import { runSaid } from "../../lib/run-said";
import { MessageFiles } from "./message-files";

/** What the person gave to launch `run`, its detail (`runSaid`): nothing when they gave nothing. */
export function PersonSide({
  run,
  answer,
  files,
  saysRefusal,
}: {
  run: EnrichedRun;
  /** The answer it opens on. */
  answer: QuestionOutcome | undefined;
  files: ReturnType<typeof useFiles>;
  /** Whether a message the reader's role does not show is said to be; else nothing stands for it. */
  saysRefusal: boolean;
}) {
  const { t } = useTranslation("agents");
  const canReadAgent = usePermissions().can("agents:read");
  // Its message is what was said.
  const reply = answer && !("in_message" in answer) ? answer : undefined;
  // An inline run that answers keeps the prompt of the one that asked, which nobody said again.
  const said = reply && run.package_ephemeral ? null : runSaid(run, canReadAgent);
  const given = useGivenAnswerFacts(run, !!reply);
  const withheld = said?.gone === "withheld" && saysRefusal && !reply;
  const refusal = useRoleRefusal(run.spaceId, RUN_INPUT_READ, withheld);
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
      {withheld && <Note>{roleRefusalText(t, "agents:run.snapshotInputNoAccess", refusal)}</Note>}
    </>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-1 max-w-[80%] text-right text-xs">{children}</p>;
}

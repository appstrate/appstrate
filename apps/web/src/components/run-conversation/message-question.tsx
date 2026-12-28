// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { extractFileIds } from "@appstrate/core/file-uri";
import { FileChip } from "@appstrate/ui/components/file-chip";
import { UserBubble, UserTurnFiles } from "@appstrate/ui/transcript/turn";
import type { useFiles } from "../../hooks/use-files";
import { usePermissions } from "../../hooks/use-permissions";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { humanizeInputKey } from "../../lib/agent-input";
import { roleRefusalText, RUN_INPUT_READ } from "../../lib/role-refusal";
import { runQuestion, type AskedInput } from "../../lib/run-question";
import { MessageFiles } from "./message-files";

/** What the person's side of a message shows, `run` being its detail (`runQuestion`). */
export function MessageQuestion({
  run,
  files,
  saysRefusal,
}: {
  run: EnrichedRun;
  files: ReturnType<typeof useFiles>;
  /** Whether a question the reader's role does not show is said to be; else nothing stands for it. */
  saysRefusal: boolean;
}) {
  const { t } = useTranslation("agents");
  const question = runQuestion(run, usePermissions().can("agents:read"));
  const withheld = question.kind === "withheld" && saysRefusal;
  const refusal = useRoleRefusal(run.spaceId, RUN_INPUT_READ, withheld);
  const { inlineFileNames } = question;

  let asked: ReactNode = null;
  switch (question.kind) {
    case "text":
    case "values":
      asked = <Asked input={question} />;
      break;
    case "inline":
      asked = (
        <div className="flex flex-col gap-3">
          <div>{question.prompt}</div>
          {question.input && <Asked input={question.input} />}
        </div>
      );
      break;
    case "expired":
    case "missing":
      asked = (
        <span className="text-muted-foreground">
          {t(question.kind === "expired" ? "run.conversation.expired" : "run.conversation.missing")}
        </span>
      );
      break;
  }

  return (
    <>
      {(run.file_counts.input > 0 || inlineFileNames.length > 0) && (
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
      {asked && <UserBubble>{asked}</UserBubble>}
      {withheld && <Note>{roleRefusalText(t, "agents:run.snapshotInputNoAccess", refusal)}</Note>}
      {question.history && <Note>{t("run.conversation.history")}</Note>}
    </>
  );
}

function Asked({ input }: { input: AskedInput }) {
  if (input.kind === "text") return <div>{input.text}</div>;
  return (
    <dl className="flex flex-col gap-2">
      {input.values.map(({ name, text }) => (
        <div key={name}>
          <dt className="text-muted-foreground text-xs">{humanizeInputKey(name)}</dt>
          <dd>{text}</dd>
        </div>
      ))}
    </dl>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-1 max-w-[80%] text-right text-xs">{children}</p>;
}

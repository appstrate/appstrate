// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import { FieldDescription } from "@appstrate/ui/components/field";
import { LaunchMessageControl } from "./launch-message-control";

/** What each run of a schedule is told, over the agent's parameters: a text, never a file. */
export function ScheduleMessageControl({
  takes,
  agentName,
  text,
  onChange,
}: {
  /** `null`: the agent takes no message, and the text stays to be read, copied and cleared. */
  takes: AgentMessageDeclaration | null;
  agentName: string;
  text: string;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex flex-col gap-2">
      <LaunchMessageControl
        takes={{ required: takes?.required ?? false, attachments: false }}
        agentName={agentName}
        value={{ text }}
        onChange={(next) => onChange(next.text ?? "")}
        error={!takes && t("schedule.messageNotTaken")}
        autoFocus={false}
      />
      {takes?.attachments && <FieldDescription>{t("schedule.sendsNoFile")}</FieldDescription>}
    </div>
  );
}

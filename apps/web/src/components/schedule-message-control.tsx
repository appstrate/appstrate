// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import { FieldDescription } from "@appstrate/ui/components/field";
import { Textarea } from "@appstrate/ui/components/textarea";
import { isWritten } from "@appstrate/ui/composer/drafts";
import { FormItem } from "@/components/app-ui/form-item";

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
  const { t } = useTranslation(["agents", "common"]);
  const label = t("run.message.label", { agent: agentName });
  const missing = takes?.required && !isWritten({ text, files: [] });
  return (
    <div className="flex flex-col gap-2">
      <FormItem
        id="schedule-message"
        label={takes?.required ? `${label} *` : label}
        hint={missing && t("common:apiError.message_required")}
        error={!takes && t("schedule.messageNotTaken")}
      >
        <Textarea rows={4} value={text} onChange={(event) => onChange(event.target.value)} />
      </FormItem>
      {takes?.attachments && <FieldDescription>{t("schedule.sendsNoFile")}</FieldDescription>}
    </div>
  );
}

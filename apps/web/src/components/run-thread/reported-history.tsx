// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { HistoryIcon } from "lucide-react";
import type { ReportedMessage } from "@appstrate/core/agent-message";
import { Fact, FactGrid } from "@appstrate/ui/components/fact-grid";
import { ACTIVITY_BLOCK_CLASS } from "@appstrate/ui/transcript/activity-line";
import { FoldedLine } from "@appstrate/ui/transcript/folded-line";

/**
 * The exchange that the application which launched a run says came before its message. Nobody here
 * recorded it: a line apart, folded, never a side of the thread.
 */
export function ReportedHistory({ lines }: { lines: readonly ReportedMessage[] }) {
  const { t } = useTranslation("agents");
  const [open, setOpen] = useState(false);
  return (
    <div className={ACTIVITY_BLOCK_CLASS}>
      <FoldedLine
        lead={<HistoryIcon aria-hidden />}
        label={t("run.thread.reported", { count: lines.length })}
        open={open}
        onOpenChange={setOpen}
      >
        <FactGrid columns={1}>
          {lines.map(({ role, content }, index) => (
            <Fact
              key={index}
              label={t(role === "user" ? "run.thread.reportedMessage" : "run.thread.reportedReply")}
            >
              {content}
            </Fact>
          ))}
        </FactGrid>
      </FoldedLine>
    </div>
  );
}

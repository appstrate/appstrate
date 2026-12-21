// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { focusOnMount } from "../../lib/focus-on-mount";
import type { ApprovalRefusalCode, RefusedTool } from "../../lib/tool-batch-decision";

/** Each refusal's sentence, worded for any number of tools, unlike `apiError.*` (« cet outil »). */
const REFUSAL_LABEL: Record<ApprovalRefusalCode, string> = {
  tool_snapshot_stale: "integrationTools.batch.refused.stale",
  tool_definition_unavailable: "integrationTools.batch.refused.unavailable",
  tool_approvals_limit: "integrationTools.batch.refused.limit",
  tool_hidden: "integrationTools.batch.refused.hidden",
};

/** The tools a batch approval left out, named under the reason they share: the focus goes there. */
export function ToolBatchRefusals({ refused }: { refused: readonly RefusedTool[] }) {
  const { t } = useTranslation("agents");
  if (refused.length === 0) return null;
  const codes = [...new Set(refused.map((tool) => tool.code))];
  return (
    <Alert
      ref={focusOnMount}
      tabIndex={-1}
      variant="warning"
      className="outline-none"
      data-testid="tool-batch-refused"
    >
      <AlertTitle>
        {t("integrationTools.batch.refused.title", { count: refused.length })}
      </AlertTitle>
      <AlertDescription className="flex flex-col gap-2">
        {codes.map((code) => (
          <div key={code} data-testid={`tool-batch-refused-${code}`}>
            <p>{t(REFUSAL_LABEL[code])}</p>
            <ul className="flex flex-wrap gap-x-3">
              {refused
                .filter((tool) => tool.code === code)
                .map(({ name }) => (
                  <li key={name}>
                    <code className="text-foreground font-mono break-all">{name}</code>
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </AlertDescription>
    </Alert>
  );
}

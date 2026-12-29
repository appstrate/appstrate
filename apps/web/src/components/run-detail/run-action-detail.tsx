// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { ToolCallItem, TranscriptItem } from "@appstrate/ui/transcript/rows";
import { useActionCalls } from "../../hooks/use-integration-usage";
import { actionsOfCall } from "../../lib/integration-calls";
import { CallDetail } from "../call-detail";
import { ErrorState } from "../page-states";

/**
 * An action of the run and the calls it made: none for a reader who may not read them, nor any that
 * another action bearing its id may have made.
 */
export function RunActionDetail({
  run,
  action,
  items,
}: {
  run: { id: string; spaceId: string | null };
  action: ToolCallItem;
  /** The run's. */
  items: readonly TranscriptItem[];
}) {
  const { t } = useTranslation("settings");
  const calls = useActionCalls(run, action.callId, action.state !== "running");
  const made = (calls.data?.data ?? []).flatMap((call) => {
    const actions = actionsOfCall(call, items);
    return actions.some(({ id }) => id === action.id)
      ? [{ call, alone: actions.length === 1 }]
      : [];
  });
  return (
    <>
      {calls.error && <ErrorState error={calls.error} compact />}
      {made.some(({ alone }) => !alone) && (
        <p className="text-muted-foreground text-sm">{t("integration.usage.call.callsUntold")}</p>
      )}
      <CallDetail
        calls={made.flatMap(({ call, alone }) => (alone ? [call] : []))}
        more={calls.data?.hasMore}
        action={{ state: "read", item: action }}
      />
    </>
  );
}

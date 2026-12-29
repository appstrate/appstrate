// SPDX-License-Identifier: Apache-2.0

import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { useActionCalls } from "../../hooks/use-integration-usage";
import { CallDetail } from "../call-detail";
import { ErrorState } from "../page-states";

/** An action of the run and the calls it made: none for a reader who may not read them. */
export function RunActionDetail({
  run,
  action,
}: {
  run: { id: string; spaceId: string | null };
  action: ToolCallItem;
}) {
  const calls = useActionCalls(run, action.callId, action.state !== "running");
  return (
    <>
      {calls.error && <ErrorState error={calls.error} compact />}
      <CallDetail
        calls={calls.data?.data ?? []}
        more={calls.data?.hasMore}
        action={{ state: "read", item: action }}
      />
    </>
  );
}

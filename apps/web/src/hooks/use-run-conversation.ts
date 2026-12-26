// SPDX-License-Identifier: Apache-2.0

import { queryOptions, useQueries } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { runConversationKeys } from "../lib/query-keys";
import { TRIGGER_FIELDS } from "../lib/run-trigger";
import { readOrgRuns, RUN_TREE_FIELDS } from "./use-run-tree";
import { useCurrentOrgId } from "./use-scope";

/** What the lists draw of a message under its conversation's line: a run line of its own. */
const MESSAGE_FIELDS = [
  ...new Set([...RUN_TREE_FIELDS, ...TRIGGER_FIELDS]),
] as const satisfies readonly (keyof EnrichedRun)[];

export type MessageRun = Pick<EnrichedRun, (typeof MESSAGE_FIELDS)[number]>;

/** Exported for its test. */
export function runConversationQuery(orgId: string | null, key: string) {
  return queryOptions({
    queryKey: runConversationKeys.of(orgId, key),
    queryFn: ({ signal }) =>
      readOrgRuns<MessageRun>(orgId, { conversation_id: key }, MESSAGE_FIELDS, signal),
  });
}

/** Every message of the conversations `keys` (`conversationKey`), newest first, in their order. */
export function useRunConversations(keys: readonly string[]) {
  const orgId = useCurrentOrgId();
  return useQueries({
    queries: keys.map((key) => ({ ...runConversationQuery(orgId, key), enabled: !!orgId })),
  });
}

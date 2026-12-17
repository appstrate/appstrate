// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { OverridesReset } from "../lib/setting-level";

/**
 * Returns spaces to the organization's value through `post`, one request (whole or nothing), as
 * every overrides pill does: `settle` puts its answer, the organization's read it changed, into
 * the cache and refreshes the other reads it moves.
 */
export function useSpacesReset<Answer>(
  post: (spaceIds: readonly string[]) => Promise<Answer>,
  settle: (qc: QueryClient, answer: Answer) => unknown,
): OverridesReset {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: post,
    onSuccess: (answer) => settle(qc, answer),
  });
  return {
    pendingIds: mutation.isPending ? (mutation.variables ?? []) : null,
    reset: (spaceIds, onSuccess) => mutation.mutate(spaceIds, { onSuccess }),
  };
}

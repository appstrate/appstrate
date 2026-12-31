// SPDX-License-Identifier: Apache-2.0

// A module value, not a local in `main.tsx`: the role preview resets the cache from OUTSIDE React.

import { MutationCache, QueryClient } from "@tanstack/react-query";
import { ApiError, isTransientError } from "../api/errors";
import { onMutationError } from "./mutation-error";
import { fileBlobKeys } from "./query-keys";
import { trackReadStarts } from "./cache-effects";

declare module "@tanstack/react-query" {
  interface Register {
    mutationMeta: {
      /** Every caller shows the failure differently, or it is a background write. */
      errorHandledByCaller?: true;
    };
  }
}

/** The API's generic 403. A lost permission is one: the gates it flips can unmount the caller before it reports. */
export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403 && error.code === "forbidden";
}

/** One retry, of a transient failure only: a refusal comes back unchanged after the retry delay. */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && isTransientError(error);
}

/**
 * The app's client: how a failure is shown is the client's, not the hook's.
 * Every failed mutation is toasted; only the `meta` opts out, and not for a `forbidden` (said
 * twice at worst).
 */
function createQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        if (!mutation.meta?.errorHandledByCaller || isForbidden(error)) onMutationError(error);
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: shouldRetryQuery,
        refetchOnWindowFocus: false,
      },
    },
  });
  trackReadStarts(client);
  return client;
}

export const queryClient = createQueryClient();

// An object URL is not garbage collected with the cache entry that holds it: revoke it when the
// entry is removed (gc, `clear()`), the one moment nobody can render it any more.
queryClient.getQueryCache().subscribe((event) => {
  if (event.type !== "removed" || event.query.queryKey[0] !== fileBlobKeys.root) return;
  const url = event.query.state.data;
  if (typeof url === "string") URL.revokeObjectURL(url);
});

// SPDX-License-Identifier: Apache-2.0

/** An integration's display name and icon, so the thread shows its brand, not its `@scope/name`. */

import { useQuery } from "@tanstack/react-query";
import { encodePackageIdPath } from "@appstrate/core/naming";
import { orgSpaceFromHeaders, requestInSpace } from "./run-events.ts";
import { useCanIn, useChatTransport } from "./runtime-context.ts";

/** What the chat reads of `GET /api/integrations/{packageId}`. */
interface IntegrationRead {
  display_name: string;
  icon: string | null;
}

/**
 * Read in `inSpaceId` (absent: the working space), under the shell's typed key: its detail reads
 * and this one are one cache entry. `undefined` until read, or when it cannot be: the caller then
 * keeps the package id.
 */
export function useIntegration(
  packageId: string | undefined,
  inSpaceId: string | undefined,
): IntegrationRead | undefined {
  const transport = useChatTransport();
  const readsIntegration = useCanIn()(inSpaceId, "integrations:read");
  const { orgId, spaceId: workingSpaceId } = orgSpaceFromHeaders(transport?.getHeaders());
  const spaceId = inSpaceId ?? workingSpaceId;
  const { data } = useQuery({
    queryKey: [
      "get",
      "/api/integrations/{packageId}",
      {
        params: {
          path: { packageId: packageId ?? "" },
          header: { "X-Org-Id": orgId, "X-Space-Id": spaceId },
        },
      },
    ],
    queryFn: async (): Promise<IntegrationRead> =>
      (
        await requestInSpace(
          transport!.request,
          inSpaceId,
        )(`/api/integrations/${encodePackageIdPath(packageId!)}`)
      ).json(),
    enabled: !!packageId && readsIntegration && !!transport && !!orgId && !!spaceId,
  });
  return data;
}

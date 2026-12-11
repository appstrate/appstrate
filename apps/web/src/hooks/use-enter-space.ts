// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { isSpaceId, studioPath } from "../lib/addresses";
import { useOrg } from "./use-org";

/**
 * Opens the Studio of `spaceId` in organization `orgId` (another organization's included): the
 * address is the scope, so this is a navigation. Answers whether the organization changed.
 */
export function useEnterSpace(): (orgId: string, spaceId: string) => boolean {
  const navigate = useNavigate();
  const { orgs, currentOrg } = useOrg();
  return useCallback(
    (orgId, spaceId) => {
      const org = orgs.find((o) => o.id === orgId);
      if (!org || !isSpaceId(spaceId)) return false;
      navigate(studioPath({ org: org.slug, space: spaceId }));
      return orgId !== currentOrg?.id;
    },
    [navigate, orgs, currentOrg],
  );
}

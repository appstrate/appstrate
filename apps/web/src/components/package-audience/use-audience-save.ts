// SPDX-License-Identifier: Apache-2.0

import { useQueryClient } from "@tanstack/react-query";
import {
  invalidatePackageActivation,
  setOrgOffer,
  useSetPackageActive,
  type OrgOffer,
} from "../../hooks/use-library";
import { removePackageFromSpace, sharePackage } from "../../hooks/use-package-shares";
import type { SaveStep } from "../../lib/audience-spaces";
import type { OfferWarning } from "../../lib/org-offer-closure";

/**
 * Writes a save's steps one at a time, then refreshes once what they touched, failed or not, so a
 * retry plans from what the server holds. Answers the offer's warnings and the spaces whose
 * activation `beforeActivate` took over.
 */
export function useAudienceSave(
  packageId: string,
  beforeActivate?: (spaceId: string) => Promise<boolean>,
) {
  const qc = useQueryClient();
  const setActive = useSetPackageActive({ errorHandledByCaller: true, invalidates: false });
  return async (steps: readonly SaveStep[]) => {
    let offered: { offer: OrgOffer; warnings: OfferWarning[] } | null = null;
    const takenOver: string[] = [];
    try {
      for (const step of steps) {
        if (step.kind === "offer") {
          const warnings = await setOrgOffer(packageId, step.offer);
          offered = step.offer && warnings.length > 0 ? { offer: step.offer, warnings } : null;
        } else if (step.verb === "share") {
          await sharePackage(packageId, step.spaceId);
        } else if (step.verb === "remove") {
          await removePackageFromSpace(packageId, step.spaceId);
        } else if (step.verb === "activate" && (await beforeActivate?.(step.spaceId))) {
          takenOver.push(step.spaceId);
        } else {
          const active = step.verb === "activate";
          await setActive.mutateAsync({ spaceId: step.spaceId, packageId, active });
        }
      }
      return { offered, takenOver };
    } finally {
      await invalidatePackageActivation(qc);
    }
  };
}

// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  invalidatePackageActivation,
  setOrgOffer,
  useSetPackageActive,
  type OrgOffer,
} from "../../hooks/use-library";
import { invalidateSchedules } from "../../hooks/use-schedules";
import { removePackageFromSpace, sharePackage } from "../../hooks/use-package-shares";
import type { SaveStep } from "../../lib/audience-spaces";
import type { OfferWarning } from "../../lib/org-offer-closure";

/**
 * Writes a save's steps in order, then refreshes once, failed or not; resolves to the offer's
 * warnings (the schedules caches too: a save can disable schedules). A `beforeActivate` that
 * returns `true` takes that activation over. The dialog shows the refusal.
 */
export function useAudienceSave(
  packageId: string,
  beforeActivate?: (spaceId: string) => Promise<boolean>,
) {
  const qc = useQueryClient();
  const setActive = useSetPackageActive({ chained: true });
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async (steps: readonly SaveStep[]) => {
      let offered: { offer: OrgOffer; warnings: OfferWarning[] } | null = null;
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
            continue;
          } else {
            const active = step.verb === "activate";
            await setActive.mutateAsync({ spaceId: step.spaceId, packageId, active });
          }
        }
        return offered;
      } finally {
        // A narrowed offer or a removed placement disables the schedules it served.
        invalidateSchedules(qc);
        await invalidatePackageActivation(qc);
      }
    },
  });
}

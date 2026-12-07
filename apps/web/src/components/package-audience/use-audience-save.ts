// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  invalidatePackageActivation,
  setPackageAccess,
  toastInactiveIntegrations,
  useSetPackageActive,
} from "../../hooks/use-library";
import { invalidateSchedules } from "../../hooks/use-schedules";
import { removePackageFromSpace } from "../../hooks/use-package-shares";
import type { SaveStep } from "../../lib/audience-spaces";
import type { OfferWarning } from "../../lib/org-offer-closure";
import { hasOrgAxis, type ReachAxes } from "../../lib/reach-axes";

/** What an access that offers the package left behind: the integrations it does not offer. */
export type OfferedClosure = { offer: ReachAxes; warnings: OfferWarning[] };

/**
 * Writes a save's steps in order (the access in one `PUT …/access`, then one space at a time), then
 * refreshes once, failed or not (the schedules caches too: a save can disable schedules). Each
 * standing placement it switches on is first put to `beforeActivate`, which returns `true` when it
 * takes that activation over: the step is skipped. A space the access joins is never asked: the
 * access places it. Resolves to the offer's warnings; `onOffered` hears them as soon as the access
 * is written, so a later step's failure does not lose them. The integrations the spaces the access
 * switched on still lack are toasted once each. The dialog shows the refusal.
 */
export function useAudienceSave(
  packageId: string,
  {
    beforeActivate,
    onOffered,
  }: {
    beforeActivate?: (spaceId: string) => Promise<boolean>;
    onOffered?: (offered: OfferedClosure) => void;
  } = {},
) {
  const { t } = useTranslation("settings");
  const qc = useQueryClient();
  const setActive = useSetPackageActive({ chained: true });
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async (planned: readonly SaveStep[]) => {
      let offered: OfferedClosure | null = null;
      try {
        for (const step of planned) {
          if (step.kind === "access") {
            const written = await setPackageAccess(packageId, step.access);
            const all = written?.warnings ?? [];
            // A space it switched on reports what it lacks there; the rest is the offer's closure.
            toastInactiveIntegrations(
              t,
              packageId,
              all.filter((warning) => warning.code === "integration_not_active"),
              { across: true },
            );
            const warnings = all.filter((warning) => warning.code !== "integration_not_active");
            const { all_personal_spaces, all_team_spaces } = step.access;
            if (hasOrgAxis(step.access) && warnings.length > 0) {
              offered = { offer: { all_personal_spaces, all_team_spaces }, warnings };
              onOffered?.(offered);
            }
          } else if (step.verb === "remove") {
            await removePackageFromSpace(packageId, step.spaceId);
          } else if (step.verb === "deactivate" || !(await beforeActivate?.(step.spaceId))) {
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

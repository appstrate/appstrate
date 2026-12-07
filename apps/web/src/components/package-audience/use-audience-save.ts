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
import { activationsOf, withoutTakenOver, type SaveStep } from "../../lib/audience-spaces";
import type { OfferWarning } from "../../lib/org-offer-closure";
import { hasOrgAxis, type ReachAxes } from "../../lib/reach-axes";

/** What an access that offers the package left behind: the integrations it does not offer. */
export type OfferedClosure = { offer: ReachAxes; warnings: OfferWarning[] };

/**
 * Writes a save's steps in order (the access in one `PUT …/access`, then the switches), then
 * refreshes once, failed or not (the schedules caches too: a save can disable schedules). Each
 * space it switches on is first put to `beforeActivate`, which returns `true` when it takes that
 * activation over: the space drops out of the save. Resolves to the offer's warnings; `onOffered`
 * hears them as soon as the access is written, so a later step's failure does not lose them. The
 * integrations a space the access switched on still lacks are toasted, as the activation door does.
 * The dialog shows the refusal.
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
        const takenOver = new Set<string>();
        if (beforeActivate) {
          for (const spaceId of activationsOf(planned)) {
            if (await beforeActivate(spaceId)) takenOver.add(spaceId);
          }
        }
        for (const step of withoutTakenOver(planned, takenOver)) {
          if (step.kind === "access") {
            const written = await setPackageAccess(packageId, step.access);
            // A space it switched on reports what it lacks there; the rest is the offer's closure.
            const [inactive, warnings] = partition(
              written?.warnings ?? [],
              (warning) => warning.code === "integration_not_active",
            );
            toastInactiveIntegrations(t, packageId, inactive);
            const { all_personal_spaces, all_team_spaces } = step.access;
            if (hasOrgAxis(step.access) && warnings.length > 0) {
              offered = { offer: { all_personal_spaces, all_team_spaces }, warnings };
              onOffered?.(offered);
            }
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

function partition<T>(items: readonly T[], test: (item: T) => boolean): [T[], T[]] {
  return [items.filter(test), items.filter((item) => !test(item))];
}

// SPDX-License-Identifier: Apache-2.0

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  invalidatePackageActivation,
  setPackageAccess,
  toastInactiveIntegrations,
  useSetPackageActive,
  type LibraryPackageItem,
} from "../../hooks/use-library";
import { useSpaces } from "../../hooks/use-spaces";
import { libraryReadSpaceId } from "../../lib/page-space";
import { invalidateAfterMove, movePackageHome } from "../../hooks/use-packages";
import { invalidateSchedules } from "../../hooks/use-schedules";
import { removePackageFromSpace } from "../../hooks/use-package-shares";
import type { SaveStep } from "../../lib/audience-spaces";
import type { OfferWarning } from "../../lib/org-offer-closure";
import type { ReachAxes } from "../../lib/reach-axes";

/** What an access that offers the package left behind: the integrations it does not offer. */
export type OfferedClosure = { offer: ReachAxes; warnings: OfferWarning[] };

/** One save: the owner it moves to, if any, then the steps planned on the library row. */
export interface AudienceSave {
  /** `PUT …/home`, written first. */
  move?: { spaceId: string; keep: boolean } | null;
  /** The steps, planned on the row as it stands once the move is written. */
  plan: (row: LibraryPackageItem) => readonly SaveStep[];
}

/**
 * Writes a save in order: the move of the owner (`PUT …/home`), then the steps `plan` derives from
 * the library row as it stands after it (`reload` reads it again once the home moved: the move
 * switches the new home on and keeps or withdraws the old one, so what is left to write changes),
 * the access in one `PUT …/access`, then one space at a time. It refreshes once at the end, failed
 * or not (the schedules caches too: a save can disable schedules). Each standing placement it
 * switches on is first put to `beforeActivate`, which returns `true` when it takes that activation
 * over: the step is skipped. A space the access joins is never asked: the access places it.
 * `onMoved` hears a written move and `onOffered` the offer's warnings as soon as they stand, so a
 * later step's refusal loses neither. The integrations the spaces the access switched on still lack
 * are toasted once each. The dialog shows the refusal.
 */
export function useAudienceSave(
  packageId: string,
  {
    row,
    reload,
    beforeActivate,
    onMoved,
    onOffered,
  }: {
    /** The library row the dialog plans on. */
    row: LibraryPackageItem | undefined;
    /** Reads the library row again from the server; rejects when it cannot. */
    reload: () => Promise<LibraryPackageItem | undefined>;
    beforeActivate?: (spaceId: string) => Promise<boolean>;
    onMoved?: () => void;
    onOffered?: (offered: OfferedClosure) => void;
  },
) {
  const { t } = useTranslation("settings");
  const qc = useQueryClient();
  const setActive = useSetPackageActive({ chained: true });
  const { data: listed } = useSpaces();
  // Every `/api/packages/…` write names a space; the server judges it in the home whatever it is.
  const actSpace = (current: LibraryPackageItem | undefined) =>
    current && listed ? libraryReadSpaceId(current, listed, null) : null;
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async ({ move, plan }: AudienceSave) => {
      let offered: OfferedClosure | null = null;
      let moved = false;
      try {
        let current = row;
        if (move) {
          await movePackageHome(packageId, move.spaceId, move.keep, actSpace(current));
          moved = true;
          onMoved?.();
          current = await reload();
        }
        for (const step of current ? plan(current) : []) {
          if (step.kind === "access") {
            const written = await setPackageAccess(packageId, step.access, actSpace(current));
            const all = written?.warnings ?? [];
            // A space it switched on reports what it lacks there; the rest is the offer's closure.
            toastInactiveIntegrations(
              t,
              packageId,
              all.filter((warning) => warning.code === "integration_not_active"),
              { across: true },
            );
            const warnings = all.filter((warning) => warning.code !== "integration_not_active");
            if (warnings.length > 0) {
              offered = { offer: { all_team_spaces: step.access.all_team_spaces }, warnings };
              onOffered?.(offered);
            }
          } else if (step.verb === "remove") {
            await removePackageFromSpace(packageId, step.spaceId, actSpace(current));
          } else if (step.verb === "deactivate" || !(await beforeActivate?.(step.spaceId))) {
            const active = step.verb === "activate";
            await setActive.mutateAsync({ spaceId: step.spaceId, packageId, active });
          }
        }
        return offered;
      } finally {
        if (moved && row) invalidateAfterMove(qc, row.type);
        // A narrowed offer or a removed placement disables the schedules it served.
        invalidateSchedules(qc);
        await invalidatePackageActivation(qc);
      }
    },
  });
}

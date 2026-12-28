// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { Share2, PackageMinus, PackagePlus } from "lucide-react";
import {
  libraryRow,
  useCatalogueLibrary,
  usePackageActivation,
  useSetPackageActive,
} from "../../hooks/use-library";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useCurrentSpaceId, useSheetPath } from "../../hooks/use-scope";
import { activationGate, runsIn } from "../../lib/catalogue-gates";
import type { OffHere } from "../../lib/package-availability";
import { deedEntry, type SpaceDeed } from "../space-deed";
import type { PackageMenuEntry } from "./package-menu";

/**
 * « Activer » / « Désactiver » on a package's Studio page: they switch the placement of the working
 * space, as the served verdict there allows (`activationGate`). Activating may lead to the sheet's
 * « Accès » first (`usePackageActivation`). `off` is what the page's band (`PackageOffHereAlert`)
 * says: where it says one, « Activer » is the band's button, never repeated here. Under « Tous les
 * espaces » the sheet's « Accès » tab decides every space at once: both give way to `manageAccess`,
 * a link to it. The reader's assistant has no such tab and one space: they stay, the band silent.
 */
export function usePlacementDeeds(packageId: string, off: OffHere) {
  const activation = usePackageActivation(packageId);
  const { data: library } = useCatalogueLibrary();
  const setActive = useSetPackageActive();
  const spaceId = useCurrentSpaceId();
  const spanning = useSpansSpaces();
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  const row = libraryRow(library, packageId);
  const everySpace = spanning && !row?.is_assistant;
  const mayDeactivate =
    !!row && !!spaceId && runsIn(row, spaceId) && activationGate(row, spaceId, false).allowed;

  const activate: SpaceDeed = {
    offered: !everySpace && (spanning || off === null) && activation.mayActivate,
    disabled: activation.pending,
    onSelect: () => activation.activate(),
  };
  const deactivate: SpaceDeed = {
    offered: !everySpace && mayDeactivate,
    disabled: setActive.isPending,
    onSelect: () => {
      if (spaceId) setActive.mutate({ spaceId, packageId, active: false });
    },
  };
  const manageAccess = {
    offered: everySpace && opens(packageId) && (activation.mayActivate || mayDeactivate),
    to: sheet(packageId, { tab: "access" }),
  };
  return { activate, deactivate, manageAccess };
}

/** The placement deeds as the package menu's entries, in its « Administration » group. */
export function placementEntries(
  deeds: ReturnType<typeof usePlacementDeeds>,
  t: TFunction,
): PackageMenuEntry[] {
  return [
    {
      id: "manage-access",
      group: "administration",
      icon: Share2,
      label: t("packages.access", { ns: "settings" }),
      hidden: !deeds.manageAccess.offered,
      to: deeds.manageAccess.to,
    },
    {
      id: "activate",
      group: "administration",
      icon: PackagePlus,
      label: t("detail.activate", { ns: "agents" }),
      ...deedEntry(deeds.activate),
    },
    {
      id: "deactivate",
      group: "administration",
      icon: PackageMinus,
      label: t("detail.deactivate", { ns: "agents" }),
      ...deedEntry(deeds.deactivate),
    },
  ];
}

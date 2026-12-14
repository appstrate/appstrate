// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { PackageMinus, PackagePlus } from "lucide-react";
import { libraryRow, useCatalogueLibrary, useSetPackageActive } from "../../hooks/use-library";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { activationGate, runsIn } from "../../lib/catalogue-gates";
import { usePackageActivationFlow } from "../package-audience/use-package-activation-flow";
import { deedEntry, type SpaceDeed } from "../space-deed";
import type { PackageMenuEntry } from "./package-menu";

/**
 * « Activer » / « Désactiver » on a package's Studio page: they switch the placement of the space
 * the page reads the package in (the working space, or under « Tous les espaces » the page's), as
 * the served verdict there allows (`activationGate`). Activating may ask « Accès » first
 * (`usePackageActivationFlow`), in `dialog`.
 */
export function usePlacementDeeds(packageId: string) {
  const activation = usePackageActivationFlow(packageId);
  const { data: library } = useCatalogueLibrary();
  const setActive = useSetPackageActive();
  const spaceId = useCurrentSpaceId();
  const row = libraryRow(library, packageId);
  const mayDeactivate =
    !!row && !!spaceId && runsIn(row, spaceId) && activationGate(row, spaceId, false).allowed;

  const activate: SpaceDeed = {
    offered: activation.mayActivate,
    disabled: activation.pending,
    onSelect: () => activation.activate(),
  };
  const deactivate: SpaceDeed = {
    offered: mayDeactivate,
    disabled: setActive.isPending,
    onSelect: () => {
      if (spaceId) setActive.mutate({ spaceId, packageId, active: false });
    },
  };
  return { activate, deactivate, dialog: activation.dialog };
}

/** The two deeds as the package menu's entries, in its « Administration » group. */
export function placementEntries(
  deeds: { activate: SpaceDeed; deactivate: SpaceDeed },
  t: TFunction,
): PackageMenuEntry[] {
  return [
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

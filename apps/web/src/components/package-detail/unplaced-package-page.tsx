// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { PackageCard } from "./package-card";
import { PackageDetailBar, type PackageFacts } from "./package-detail-bar";
import { PackageOffHereAlert } from "./package-off-here-alert";

/**
 * A Studio page whose package is not placed in the working space: its content answers from
 * another of the reader's spaces (RBAC spec §6.8), but nothing of this space's (runs, memory,
 * configuration, connections) exists. The page says so, offers the activation, and shows what the
 * package is; its sheet holds the rest.
 */
export function UnplacedPackagePage({
  detail,
  definition,
}: {
  detail: PackageFacts;
  /** Its « Définition » card (`DefinitionCard`). */
  definition: ReactNode;
}) {
  return (
    <>
      <PackageDetailBar detail={detail} />
      <PackageOffHereAlert packageId={detail.id} off="unplaced" />
      <div className="grid gap-6 lg:grid-cols-2">
        {definition}
        <PackageCard detail={detail} />
      </div>
    </>
  );
}

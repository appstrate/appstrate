// SPDX-License-Identifier: Apache-2.0

import { packageRest, sheetRest, type OrgRest, type SheetTab, type StudioRest } from "./addresses";
import type { NewPackageType } from "./new-package-body";

/** The tab of its sheet where its author writes it next. */
const SHEET_LANDING: Record<Exclude<NewPackageType, "integration">, SheetTab> = {
  agent: "definition",
  skill: "files",
};

/** An integration lands on its Studio page in the creating scope. */
export function createdPackageLanding(
  type: NewPackageType,
  packageId: string,
  paths: { studio: (rest: StudioRest) => string; org: (rest: OrgRest) => string },
): string {
  if (type === "integration") return paths.studio(packageRest("integration", packageId));
  return `${paths.org(sheetRest(packageId))}#${SHEET_LANDING[type]}`;
}

// SPDX-License-Identifier: Apache-2.0

import { packageRest, sheetRest, type OrgRest, type SheetTab, type StudioRest } from "./addresses";
import type { NewPackageType } from "./new-package-body";

/** Where a package lands once created: the tab of its sheet where its author writes it next. */
const SHEET_LANDING: Record<Exclude<NewPackageType, "integration">, SheetTab> = {
  // An agent is authored through its definition forms (identity, schema, skills, integrations).
  agent: "definition",
  // A skill is its SKILL.md: the files are where it is written.
  skill: "files",
};

/**
 * The address a newly created package opens: an agent or a skill on its sheet, where its
 * definition and files are edited; an integration on its Studio page in the creating scope.
 */
export function createdPackageLanding(
  type: NewPackageType,
  packageId: string,
  paths: { studio: (rest: StudioRest) => string; org: (rest: OrgRest) => string },
): string {
  if (type === "integration") return paths.studio(packageRest("integration", packageId));
  return `${paths.org(sheetRest(packageId))}#${SHEET_LANDING[type]}`;
}

// SPDX-License-Identifier: Apache-2.0

import { GROUP_LABELS, type PackageMenuGroup } from "./package-menu";
import { PackageActionsMenu } from "./package-actions-menu";
import { usePackageActions, type PackageActionsProps } from "./use-package-actions";

/** The sheet's groups: its building deeds are the package's, of any type. */
const SHEET_GROUP_LABELS: Record<PackageMenuGroup, string> = {
  ...GROUP_LABELS,
  build: "detail.actions.package",
};

/**
 * The package sheet's « Actions » menu (`usePackageActions`) and the dialogs it opens. Its space
 * picker chooses where « Dupliquer » and « Utiliser dans un agent » act.
 */
export function PackageActionsDropdown(props: PackageActionsProps) {
  const { sections, dialogs } = usePackageActions(props);
  return (
    <PackageActionsMenu sections={sections} dialogs={dialogs} groupLabels={SHEET_GROUP_LABELS} />
  );
}

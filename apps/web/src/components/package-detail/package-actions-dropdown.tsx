// SPDX-License-Identifier: Apache-2.0

import { PackageActionsMenu } from "./package-actions-menu";
import { usePackageActions, type PackageActionsProps } from "./use-package-actions";

/**
 * The package sheet's « Actions » menu (`usePackageActions`) and the dialogs it opens. Its space
 * picker chooses where « Dupliquer » and « Utiliser dans un agent » act.
 */
export function PackageActionsDropdown(props: PackageActionsProps) {
  const { sections, dialogs } = usePackageActions(props);
  return <PackageActionsMenu sections={sections} dialogs={dialogs} />;
}

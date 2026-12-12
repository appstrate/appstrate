// SPDX-License-Identifier: Apache-2.0

import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenuLabel, DropdownMenuSeparator } from "@appstrate/ui/components/dropdown-menu";
import { PageActionsMenu } from "../page-actions-menu";
import { GROUP_LABELS, type PackageMenuGroup } from "./package-menu";
import { MenuActionItem } from "../menu-action";
import { usePackageActions, type PackageActionsProps } from "./use-package-actions";

/** The sheet's groups: its building deeds are the package's, of any type. */
const SHEET_GROUP_LABELS: Record<PackageMenuGroup, string> = {
  ...GROUP_LABELS,
  build: "detail.actions.package",
};

/** The package sheet's « Actions » menu (`usePackageActions`) and the dialogs it opens. */
export function PackageActionsDropdown(props: PackageActionsProps) {
  const { sections, dialogs } = usePackageActions(props);
  const { t } = useTranslation("agents");
  return (
    <>
      <PageActionsMenu contentClassName="min-w-64">
        {sections.map(({ group, entries: items }, index) => (
          <Fragment key={group}>
            {index > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel>{t(SHEET_GROUP_LABELS[group])}</DropdownMenuLabel>
            {items.map((entry) => (
              <MenuActionItem key={entry.id} action={entry} />
            ))}
          </Fragment>
        ))}
      </PageActionsMenu>
      {dialogs}
    </>
  );
}

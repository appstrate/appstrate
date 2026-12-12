// SPDX-License-Identifier: Apache-2.0

import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenuLabel, DropdownMenuSeparator } from "@appstrate/ui/components/dropdown-menu";
import { PageActionsMenu } from "../page-actions-menu";
import { MenuActionItem } from "../menu-action";
import { GROUP_LABELS, type PackageMenuGroup, type menuSections } from "./package-menu";

/**
 * A package page's « Actions » menu, drawn from the sections its hook builds (`useAgentActions` on
 * the Studio page, `usePackageActions` on the sheet), and the dialogs its entries open. Split with
 * the page's space picker across spaces: the entries acting in a space act in the page's.
 * `groupLabels` heads each group (`agents` keys); `sections` is `undefined` while the hook cannot
 * tell yet, and nothing is drawn.
 */
export function PackageActionsMenu({
  sections,
  dialogs,
  groupLabels = GROUP_LABELS,
}: {
  sections: ReturnType<typeof menuSections> | undefined;
  dialogs: ReactNode;
  groupLabels?: Record<PackageMenuGroup, string>;
}) {
  const { t } = useTranslation("agents");
  if (!sections) return null;
  return (
    <>
      <PageActionsMenu inPageSpace="menu" contentClassName="min-w-64">
        {sections.map(({ group, entries }, index) => (
          <Fragment key={group}>
            {index > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel>{t(groupLabels[group])}</DropdownMenuLabel>
            {entries.map((entry) => (
              <MenuActionItem key={entry.id} action={entry} />
            ))}
          </Fragment>
        ))}
      </PageActionsMenu>
      {dialogs}
    </>
  );
}

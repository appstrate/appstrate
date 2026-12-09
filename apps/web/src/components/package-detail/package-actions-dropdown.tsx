// SPDX-License-Identifier: Apache-2.0

import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenuLabel, DropdownMenuSeparator } from "@appstrate/ui/components/dropdown-menu";
import { PageActionsMenu } from "../page-actions-menu";
import type { PackageMenuGroup } from "./package-menu";
import { MenuActionItem } from "../menu-action";
import { usePackageActions, type PackageActionsDropdownProps } from "./use-package-actions";

const GROUP_LABELS: Record<PackageMenuGroup, string> = {
  build: "detail.actions.agent",
  execution: "detail.actions.execution",
  export: "detail.actions.export",
  administration: "detail.actions.administration",
};

export function PackageActionsDropdown(props: PackageActionsDropdownProps) {
  const { primary, sections, dialogs } = usePackageActions(props);
  const { t } = useTranslation("agents");
  return (
    <>
      {/* A package's header deed is « Activer », the bar's one filled button. */}
      <PageActionsMenu
        primary={primary}
        filled
        inPageSpace="menu"
        contentClassName={props.agent ? "min-w-64" : undefined}
      >
        {sections.map(({ group, entries: items }, index) => (
          <Fragment key={group}>
            {index > 0 && <DropdownMenuSeparator />}
            {props.agent && <DropdownMenuLabel>{t(GROUP_LABELS[group])}</DropdownMenuLabel>}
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

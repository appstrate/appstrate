// SPDX-License-Identifier: Apache-2.0

import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenuLabel, DropdownMenuSeparator } from "@appstrate/ui/components/dropdown-menu";
import { PageActionsMenu } from "../page-actions-menu";
import { MenuActionItem } from "../menu-action";
import { GROUP_LABELS } from "./package-menu";
import { useAgentActions } from "./use-agent-actions";

/** The agent Studio page's Actions menu (`useAgentActions`) and the dialogs it opens. */
export function AgentActions({ packageId }: { packageId: string }) {
  const { t } = useTranslation("agents");
  const { sections, dialogs } = useAgentActions(packageId);
  if (!sections) return null;
  return (
    <>
      <PageActionsMenu inPageSpace="menu" contentClassName="min-w-64">
        {sections.map(({ group, entries }, index) => (
          <Fragment key={group}>
            {index > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel>{t(GROUP_LABELS[group])}</DropdownMenuLabel>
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

// SPDX-License-Identifier: Apache-2.0

import { Children, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ChevronDown, MoreHorizontal } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import { cn } from "@appstrate/ui/cn";
import {
  TOOLBAR_ACTION,
  TOOLBAR_PHONE_HIDDEN,
  TOOLBAR_PHONE_ICON,
  TOOLBAR_PHONE_LABEL,
} from "../lib/toolbar-button";
import { MenuActionItem } from "./menu-action";
import { HeaderActionButton } from "./header-action-button";
import { DisabledReasonTooltip } from "./disabled-reason-tooltip";
import { replacingNavigation, type MenuAction } from "../lib/menu-action";

interface PageActionsMenuProps {
  primary?: MenuAction;
  actions?: readonly MenuAction[];
  children?: ReactNode;
  disabled?: boolean;
  contentClassName?: string;
}

/**
 * A page's actions: its `primary` deed as a header button, then one stable « Actions » trigger at every width
 * carrying the rest — `actions` first, then any `children` (an entry `MenuAction`
 * cannot say). A menu with nothing left to offer draws no trigger. `disabled` keeps
 * the trigger where it always is when the caller may not act (wrap it in a
 * `DisabledReasonTooltip`); `contentClassName` widens the menu. Both carry an icon (« … » for
 * the trigger) and shrink to it on a phone, the words kept as their accessible names.
 */
export function PageActionsMenu({
  primary,
  actions,
  children,
  disabled = false,
  contentClassName,
}: PageActionsMenuProps) {
  const { t } = useTranslation("common");
  const offered = (actions ?? []).filter((action) => !action.hidden);
  const hasChildren = Children.toArray(children).length > 0;
  const button = primary && !primary.hidden ? <PageActionButton action={primary} /> : null;

  const empty = offered.length === 0 && !hasChildren;
  const trigger = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn(TOOLBAR_ACTION, TOOLBAR_PHONE_ICON)}
      disabled={disabled}
      data-page-actions-trigger
    >
      <MoreHorizontal />
      <span className={TOOLBAR_PHONE_LABEL}>{t("pageActions.label")}</span>
      <ChevronDown className={TOOLBAR_PHONE_HIDDEN} />
    </Button>
  );
  const menuButton = disabled ? (
    trigger
  ) : empty ? null : (
    <DropdownMenu>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent align="end" className={contentClassName}>
        {offered.map((action) => (
          <MenuActionItem key={action.id} action={action} pageAction />
        ))}
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  if (!button) return menuButton;
  if (!menuButton) return button;
  return (
    <div className="flex items-center gap-2">
      {button}
      {menuButton}
    </div>
  );
}

/**
 * A page's primary deed as a header button (`HeaderActionButton`), read
 * from the same `MenuAction` a menu entry would be: a link for `to`/`href`, held back with its
 * `reason`. Marked `data-page-action` with its id, like the menu
 * entry it replaces. The caller skips a `hidden` one.
 */
function PageActionButton({ action }: { action: MenuAction }) {
  const Icon = action.icon;
  const button = {
    className: TOOLBAR_PHONE_ICON,
    "data-page-action": action.id,
    ...(action.testId ? { "data-testid": action.testId } : {}),
    children: (
      <>
        <Icon />
        <span className={TOOLBAR_PHONE_LABEL}>{action.label}</span>
      </>
    ),
  };

  if (action.disabled || action.reason) {
    return (
      <DisabledReasonTooltip reason={action.reason}>
        <HeaderActionButton {...button} disabled />
      </DisabledReasonTooltip>
    );
  }
  const link =
    action.to !== undefined ? (
      <Link to={action.to} onClick={replacingNavigation(action.onSelect)} />
    ) : action.href !== undefined ? (
      <a href={action.href} target="_blank" rel="noopener noreferrer" />
    ) : undefined;
  return (
    <HeaderActionButton {...button} render={link} onClick={link ? undefined : action.onSelect} />
  );
}

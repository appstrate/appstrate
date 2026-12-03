// SPDX-License-Identifier: Apache-2.0

import { Children, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ChevronDown, MoreHorizontal } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import { cn } from "@appstrate/ui/cn";
import { TOOLBAR_ACTION, TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../lib/toolbar-button";
import { MenuActionItem } from "./menu-action";
import { HeaderActionButton } from "./header-action-button";
import { DisabledReasonTooltip } from "./disabled-reason-tooltip";
import { SpaceChoiceDropdown } from "./space-choice-menu";
import { replacingNavigation, type MenuAction } from "../lib/menu-action";

/**
 * A page's actions: its `primary` deed as a header button (`filled` for the bar's
 * one filled button, Activer), then one stable « Actions » trigger at every width
 * carrying the rest — `actions` first, then any `children` (an entry `MenuAction`
 * cannot say). A menu with nothing left to offer draws no trigger. `disabled` keeps
 * the trigger where it always is when the caller may not act (wrap it in a
 * `DisabledReasonTooltip`); `contentClassName` widens the menu. On a phone both shrink to
 * their icon (« … » for the trigger), the words kept as their accessible names.
 */
export function PageActionsMenu({
  primary,
  filled = false,
  actions,
  children,
  disabled = false,
  contentClassName,
}: {
  primary?: MenuAction;
  filled?: boolean;
  actions?: readonly MenuAction[];
  children?: ReactNode;
  disabled?: boolean;
  contentClassName?: string;
}) {
  const { t } = useTranslation("common");
  const offered = (actions ?? []).filter((action) => !action.hidden);
  const hasChildren = Children.toArray(children).length > 0;
  const button =
    primary && !primary.hidden ? <PageActionButton action={primary} filled={filled} /> : null;

  const trigger = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn(TOOLBAR_ACTION, TOOLBAR_PHONE_ICON)}
      disabled={disabled}
      data-page-actions-trigger
    >
      <MoreHorizontal className="sm:hidden" />
      <span className={TOOLBAR_PHONE_LABEL}>{t("pageActions.label")}</span>
      <ChevronDown className="max-sm:hidden" />
    </Button>
  );
  const menu = disabled ? (
    trigger
  ) : offered.length === 0 && !hasChildren ? null : (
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

  if (!button) return menu;
  if (!menu) return button;
  return (
    <div className="flex items-center gap-2">
      {button}
      {menu}
    </div>
  );
}

/**
 * A page's primary deed as a header button (`HeaderActionButton`, `filled` for Activer), read
 * from the same `MenuAction` a menu entry would be: a link for `to`/`href`, a menu of spaces for
 * `inSpaces`, held back with its `reason`. Marked `data-page-action` with its id, like the menu
 * entry it replaces.
 */
function PageActionButton({ action, filled = false }: { action: MenuAction; filled?: boolean }) {
  if (action.hidden) return null;
  const Icon = action.icon;
  const disabled = action.disabled || !!action.reason;
  const marks = {
    "data-page-action": action.id,
    ...(action.testId ? { "data-testid": action.testId } : {}),
  };
  const body = (
    <>
      <Icon />
      <span className={TOOLBAR_PHONE_LABEL}>{action.label}</span>
    </>
  );

  if (disabled) {
    return (
      <DisabledReasonTooltip reason={action.reason}>
        <HeaderActionButton primary={filled} className={TOOLBAR_PHONE_ICON} disabled {...marks}>
          {body}
        </HeaderActionButton>
      </DisabledReasonTooltip>
    );
  }
  if (action.inSpaces) {
    return (
      <SpaceChoiceDropdown choice={action.inSpaces}>
        <HeaderActionButton primary={filled} className={TOOLBAR_PHONE_ICON} {...marks}>
          {body}
        </HeaderActionButton>
      </SpaceChoiceDropdown>
    );
  }
  const link =
    action.to !== undefined ? (
      <Link to={action.to} onClick={replacingNavigation(action.onSelect)} />
    ) : action.href !== undefined ? (
      <a href={action.href} target="_blank" rel="noopener noreferrer" />
    ) : undefined;
  return (
    <HeaderActionButton
      primary={filled}
      className={TOOLBAR_PHONE_ICON}
      render={link}
      onClick={link ? undefined : action.onSelect}
      {...marks}
    >
      {body}
    </HeaderActionButton>
  );
}

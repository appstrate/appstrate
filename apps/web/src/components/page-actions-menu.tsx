// SPDX-License-Identifier: Apache-2.0

import { Children, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ChevronDown, MoreHorizontal } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { ButtonGroup } from "@appstrate/ui/components/button-group";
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
import { PageSpaceMenuHead, PageSpacePicker } from "./page-space-picker";
import { usePageSpace } from "../hooks/use-page-space";
import { replacingNavigation, type MenuAction } from "../lib/menu-action";

interface PageActionsMenuProps {
  primary?: MenuAction;
  filled?: boolean;
  /** The part that acts in the page's space: split in « Tous les espaces ». */
  inPageSpace?: "primary" | "menu";
  actions?: readonly MenuAction[];
  children?: ReactNode;
  disabled?: boolean;
  contentClassName?: string;
}

/**
 * A page's actions: its `primary` deed as a header button (`filled` for the bar's
 * one filled button, Activer), then one stable « Actions » trigger at every width
 * carrying the rest — `actions` first, then any `children` (an entry `MenuAction`
 * cannot say). A menu with nothing left to offer draws no trigger. `disabled` keeps
 * the trigger where it always is when the caller may not act (wrap it in a
 * `DisabledReasonTooltip`); `contentClassName` widens the menu. Both carry an icon (« … » for
 * the trigger) and shrink to it on a phone, the words kept as their accessible names.
 */
export function PageActionsMenu({
  primary,
  filled = false,
  inPageSpace,
  actions,
  children,
  disabled = false,
  contentClassName,
}: PageActionsMenuProps) {
  const page = usePageSpace();
  const split = page.on && page.spaces.length > 0 ? inPageSpace : undefined;
  const { t } = useTranslation("common");
  const offered = (actions ?? []).filter((action) => !action.hidden);
  const hasChildren = Children.toArray(children).length > 0;
  const splitMenu = split === "menu";
  const primaryButton =
    primary && !primary.hidden ? <PageActionButton action={primary} filled={filled} /> : null;
  const button =
    primaryButton && split === "primary" ? (
      <ButtonGroup seamless>
        {primaryButton}
        <PageSpacePicker />
      </ButtonGroup>
    ) : (
      primaryButton
    );

  const empty = offered.length === 0 && !hasChildren;
  // Kept greyed while the picker may still lead to a space that offers something.
  const keptEmpty = splitMenu && empty && page.spaces.length > 1;
  // Split, the picker beside it carries the group's one chevron.
  const joined = splitMenu && !disabled;
  const trigger = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn(TOOLBAR_ACTION, TOOLBAR_PHONE_ICON, joined && "rounded-r-none")}
      disabled={disabled || keptEmpty}
      data-page-actions-trigger
    >
      <MoreHorizontal />
      <span className={TOOLBAR_PHONE_LABEL}>{t("pageActions.label")}</span>
      {!joined && <ChevronDown className="max-sm:hidden" />}
    </Button>
  );
  const menu = disabled ? (
    trigger
  ) : keptEmpty ? (
    <DisabledReasonTooltip reason={page.unavailable}>{trigger}</DisabledReasonTooltip>
  ) : empty ? null : (
    <DropdownMenu>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent align="end" className={contentClassName}>
        {splitMenu && <PageSpaceMenuHead />}
        {offered.map((action) => (
          <MenuActionItem key={action.id} action={action} pageAction />
        ))}
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const menuButton =
    menu && joined ? (
      <ButtonGroup seamless>
        {menu}
        <PageSpacePicker />
      </ButtonGroup>
    ) : (
      menu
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
 * A page's primary deed as a header button (`HeaderActionButton`, `filled` for Activer), read
 * from the same `MenuAction` a menu entry would be: a link for `to`/`href`, a menu of spaces for
 * `inSpaces`, held back with its `reason`. Marked `data-page-action` with its id, like the menu
 * entry it replaces. The caller skips a `hidden` one.
 */
function PageActionButton({ action, filled }: { action: MenuAction; filled: boolean }) {
  const Icon = action.icon;
  const button = {
    primary: filled,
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
  if (action.inSpaces) {
    return (
      <SpaceChoiceDropdown choice={action.inSpaces}>
        <HeaderActionButton {...button} />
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
    <HeaderActionButton {...button} render={link} onClick={link ? undefined : action.onSelect} />
  );
}

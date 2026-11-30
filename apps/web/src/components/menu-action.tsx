// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { DropdownMenuItem, DropdownMenuLinkItem } from "@appstrate/ui/components/dropdown-menu";
import { replacingNavigation, type MenuAction } from "../lib/menu-action";
import { SpaceChoiceSubmenu } from "./space-choice-menu";

/** A disabled menu item takes no focus or pointer event: its reason is shown, not titled. */
function DisabledItemLabel({ label, reason }: { label: string; reason?: string }) {
  if (!reason) return label;
  return (
    <span className="flex max-w-56 flex-col">
      {label}
      <span className="text-xs">{reason}</span>
    </span>
  );
}

/** A deed as a menu entry (a sub-menu of spaces when it asks for one, `inSpaces`). A page's deed is marked `data-page-action` with its id. */
export function MenuActionItem({
  action,
  pageAction = false,
}: {
  action: MenuAction;
  pageAction?: boolean;
}) {
  const Icon = action.icon;
  const disabled = action.disabled || !!action.reason;
  const marks = {
    ...(pageAction ? { "data-page-action": action.id } : {}),
    ...(action.testId ? { "data-testid": action.testId } : {}),
  };
  // The reader chooses the space first: the entry opens the menu of them.
  if (action.inSpaces && !disabled) {
    return (
      <SpaceChoiceSubmenu
        choice={action.inSpaces}
        trigger={
          <>
            <Icon />
            {action.label}
          </>
        }
        marks={marks}
      />
    );
  }
  const body = (
    <>
      <Icon />
      <DisabledItemLabel label={action.label} reason={action.reason} />
    </>
  );
  const variant = action.destructive ? "destructive" : "default";
  const link =
    action.to !== undefined ? (
      <Link to={action.to} onClick={replacingNavigation(action.onSelect)} />
    ) : action.href !== undefined ? (
      <a href={action.href} target="_blank" rel="noopener noreferrer" />
    ) : undefined;
  // A link item has no disabled state: a disabled deed is a plain item that does nothing.
  if (link && !disabled) {
    return (
      <DropdownMenuLinkItem variant={variant} render={link} {...marks}>
        {body}
      </DropdownMenuLinkItem>
    );
  }
  return (
    <DropdownMenuItem
      variant={variant}
      disabled={disabled}
      onClick={link ? undefined : action.onSelect}
      {...marks}
    >
      {body}
    </DropdownMenuItem>
  );
}

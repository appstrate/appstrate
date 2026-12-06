// SPDX-License-Identifier: Apache-2.0

/**
 * The space an action naming no space acts in, chosen where the action is (`useSpaceAction`'s
 * `choose`): its own trigger opens a menu of the spaces it may act in, under a label naming the
 * deed (« Créer dans… »); an entry of a menu opens them as its sub-menu, which its own words name
 * (a level of the sheet on a phone). One click on a space acts; nothing else is asked.
 */
import type { ReactElement, ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import type { SpaceChoiceMenu } from "../lib/menu-action";
import { SpaceName } from "./space-name";

/** One entry per space. */
function SpaceChoiceItems({ choice }: { choice: SpaceChoiceMenu }) {
  return (
    <>
      {choice.spaces.map((space) => (
        <DropdownMenuItem key={space.id} onClick={() => choice.onPick(space.id)}>
          <SpaceName space={space} size="md" className="flex-1" />
        </DropdownMenuItem>
      ))}
    </>
  );
}

/**
 * `children` (a button) as the trigger of the menu of spaces when there is a choice;
 * as they are otherwise. The trigger's own click does nothing then (`useSpaceAction`'s `run`).
 */
export function SpaceChoiceDropdown({
  choice,
  children,
}: {
  choice: SpaceChoiceMenu | undefined;
  children: ReactElement;
}) {
  if (!choice) return children;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={children} />
      {/* A portal still bubbles through the React tree: a pick must not reach a row's own click. */}
      <DropdownMenuContent
        align="end"
        className="min-w-56"
        title={choice.label}
        onClick={(event) => event.stopPropagation()}
      >
        <SpaceChoiceItems choice={choice} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A menu entry whose deed asks for the space first: a sub-menu of them, named by the entry. */
export function SpaceChoiceSubmenu({
  choice,
  trigger,
  marks,
}: {
  choice: SpaceChoiceMenu;
  trigger: ReactNode;
  marks?: Record<string, string>;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger {...marks}>{trigger}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-56">
        <SpaceChoiceItems choice={choice} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

// SPDX-License-Identifier: Apache-2.0

import { PlusIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { Button } from "../components/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip.tsx";
import { takesFile, type FilePlace } from "./files.ts";
import type { Composer } from "./use-composer.ts";

/**
 * `＋`: the file picker for the one place there is, else a menu of the places by name. While files are
 * for none, the menu asks which one they go to; those it does not take keep waiting.
 */
export function AttachButton({ composer, className }: { composer: Composer; className?: string }) {
  const { places, files, space, menuOpen, setMenuOpen, t } = composer;
  if (places.length === 0) return null;
  const unplaced = files.filter(({ mark }) => mark?.kind === "unplaced");
  const asks = unplaced.length > 0;
  const unavailable = !asks && "unavailable" in space ? space.unavailable : undefined;
  const menu = asks || places.length > 1;
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className={cn("text-muted-foreground shrink-0 rounded-lg", className)}
      aria-label={t("composer.attach")}
      disabled={unavailable !== undefined || !composer.attach}
      onClick={menu ? undefined : () => composer.pick?.()}
    >
      <PlusIcon />
    </Button>
  );
  if (unavailable !== undefined) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={<span tabIndex={0} className={cn("inline-flex shrink-0", className)} />}
        >
          {button}
          <span className="sr-only">{unavailable}</span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-64 text-xs">
          {unavailable}
        </TooltipContent>
      </Tooltip>
    );
  }
  if (!menu) return button;
  const choose = (place: FilePlace) => {
    if (!asks) composer.pick?.(place.id);
    for (const file of unplaced) if (takesFile(place, file)) composer.place(file.id, place.id);
  };
  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger render={button} />
      <DropdownMenuContent
        align="start"
        title={asks ? t("composer.whichField", { count: unplaced.length }) : undefined}
        sheetTitle={t("composer.attach")}
      >
        {places
          .filter((place) => !asks || unplaced.some((file) => takesFile(place, file)))
          .map((place) => (
            <DropdownMenuItem key={place.id ?? ""} onClick={() => choose(place)}>
              {place.id === null ? t("composer.attachToMessage") : place.label}
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

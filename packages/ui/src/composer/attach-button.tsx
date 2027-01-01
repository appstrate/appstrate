// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps, ReactNode } from "react";
import { PlusIcon } from "lucide-react";
import { Button } from "../components/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip.tsx";
import { limitsText } from "../files/refusals.ts";
import { takesFile, type FilePlace } from "./files.ts";
import type { Composer } from "./use-composer.ts";

function Tip({
  says,
  ...trigger
}: { says: ReactNode } & Pick<ComponentProps<typeof TooltipTrigger>, "render" | "children">) {
  return (
    <Tooltip>
      <TooltipTrigger {...trigger} />
      <TooltipContent side="top" className="max-w-64 text-xs">
        {says}
      </TooltipContent>
    </Tooltip>
  );
}

/** A place by its name, over what its person is told of it. */
function PlaceName({ place, composer: { t, locale } }: { place: FilePlace; composer: Composer }) {
  const told = [
    place.description,
    ...limitsText(place.limits, { t, locale }),
    place.id !== null && place.inSettings && t("composer.fileInSettings"),
  ].filter(Boolean);
  return (
    <span className="flex flex-col md:max-w-56">
      {place.id === null ? t("composer.attachToMessage") : place.label}
      {told.length > 0 && <span className="text-muted-foreground text-xs">{told.join(" · ")}</span>}
    </span>
  );
}

/**
 * `＋`: the file picker for the one place there is, named on hover, else a menu of the places. While
 * files are for none, the menu asks which one they go to; those it does not take keep waiting.
 */
export function AttachButton({ composer }: { composer: Composer }) {
  const { places, files, space, menuOpen, setMenuOpen, t } = composer;
  const [only] = places;
  if (!only) return null;
  const unplaced = files.filter(({ mark }) => mark?.kind === "unplaced");
  const asks = unplaced.length > 0;
  const unavailable = !asks && "unavailable" in space ? space.unavailable : undefined;
  const menu = asks || places.length > 1;
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="text-muted-foreground shrink-0 rounded-lg"
      aria-label={t("composer.attach")}
      disabled={unavailable !== undefined || !composer.attach}
      onClick={menu ? undefined : () => composer.pick?.()}
    >
      <PlusIcon />
    </Button>
  );
  if (unavailable !== undefined) {
    return (
      <Tip says={unavailable} render={<span tabIndex={0} className="inline-flex shrink-0" />}>
        {button}
        <span className="sr-only">{unavailable}</span>
      </Tip>
    );
  }
  if (!menu) return <Tip says={<PlaceName place={only} composer={composer} />} render={button} />;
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
              <PlaceName place={place} composer={composer} />
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

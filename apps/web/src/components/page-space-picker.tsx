// SPDX-License-Identifier: Apache-2.0

/** The space picker of « Tous les espaces »: the half of a split button, and the head of an Actions menu. */

import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { DropdownMenuLabel, DropdownMenuSeparator } from "@appstrate/ui/components/dropdown-menu";
import { cn } from "@appstrate/ui/cn";
import { TOOLBAR_ACTION } from "../lib/toolbar-button";
import { spaceLabel } from "../lib/space-label";
import { usePageSpace } from "../hooks/use-page-space";
import { SpaceChoiceDropdown, SpaceChoiceSubmenu } from "./space-choice-menu";
import { SpaceTile } from "./space-name";

type PickerSpace = Parameters<typeof SpaceTile>[0]["space"] &
  Parameters<typeof spaceLabel>[0] & { id: string };

/** The choice among `spaces`, `space` marked, and the marked space's name. */
function useSpaceChoice(
  spaces: readonly PickerSpace[],
  space: PickerSpace | undefined,
  onPick: (spaceId: string) => void,
) {
  const { t } = useTranslation("common");
  return {
    t,
    choice: { label: t("pageSpace.choose"), spaces, onPick, selectedId: space?.id },
    name: space ? spaceLabel(space, t) : undefined,
  };
}

/** {@link useSpaceChoice} over the page's spaces (`usePageSpace`). */
function usePageSpaceChoice() {
  const page = usePageSpace();
  return { page, ...useSpaceChoice(page.spaces, page.space, page.pick) };
}

/**
 * The picker half of a split button over `spaces`, `space` marked: the page's (`PageSpacePicker`)
 * or the catalogue's. One possible space is its tile alone, no chevron.
 */
export function SpacePicker({
  spaces,
  space,
  onPick,
}: {
  spaces: readonly PickerSpace[];
  space: PickerSpace | undefined;
  onPick: (spaceId: string) => void;
}) {
  const { t, choice, name } = useSpaceChoice(spaces, space, onPick);
  if (spaces.length === 0) return null;
  const label = name ? t("pageSpace.pick", { space: name }) : t("pageSpace.choose");
  const look = {
    variant: "outline",
    size: "sm",
    className: cn(TOOLBAR_ACTION, "px-2"),
  } as const;
  const tile = space ? <SpaceTile space={space} /> : null;

  if (spaces.length === 1) {
    return (
      <Button
        {...look}
        className={cn(look.className, "pointer-events-none")}
        render={<span role="img" aria-label={label} />}
      >
        {tile}
      </Button>
    );
  }
  return (
    <SpaceChoiceDropdown choice={choice}>
      <Button type="button" aria-label={label} data-testid="page-space-picker" {...look}>
        {tile ?? <span>{t("pageSpace.choose")}</span>}
        <ChevronDown />
      </Button>
    </SpaceChoiceDropdown>
  );
}

/** The page's space picker, in « Tous les espaces ». */
export function PageSpacePicker() {
  const page = usePageSpace();
  if (!page.spanning) return null;
  return <SpacePicker spaces={page.spaces} space={page.space} onPick={page.pick} />;
}

/** The first entries of an Actions menu across spaces: the page's space, and the way to change it. */
export function PageSpaceMenuHead() {
  const { page, t, choice, name } = usePageSpaceChoice();
  if (!page.spanning || page.spaces.length === 0) return null;
  const text = name ? t("pageSpace.inSpace", { space: name }) : t("pageSpace.choose");
  const body = (
    <>
      {page.space && <SpaceTile space={page.space} size="md" />}
      {text}
    </>
  );
  return (
    <>
      {page.spaces.length === 1 ? (
        <DropdownMenuLabel className="flex items-center gap-2">{body}</DropdownMenuLabel>
      ) : (
        <SpaceChoiceSubmenu
          choice={choice}
          trigger={body}
          marks={{ "data-testid": "page-space-menu-head" }}
        />
      )}
      <DropdownMenuSeparator />
    </>
  );
}

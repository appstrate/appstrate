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

function usePageSpaceChoice() {
  const { t } = useTranslation("common");
  const page = usePageSpace();
  return {
    page,
    t,
    choice: {
      label: t("pageSpace.choose"),
      spaces: page.spaces,
      onPick: page.pick,
      selectedId: page.space?.id,
    },
    name: page.space ? spaceLabel(page.space, t) : undefined,
  };
}

/** The picker half of a split button. One possible space is its tile alone, no chevron. */
export function PageSpacePicker() {
  const { page, t, choice, name } = usePageSpaceChoice();
  if (!page.on || page.spaces.length === 0) return null;
  const label = name ? t("pageSpace.pick", { space: name }) : t("pageSpace.choose");
  const look = { variant: "outline", size: "sm", className: cn(TOOLBAR_ACTION, "px-2") } as const;
  const tile = page.space ? <SpaceTile space={page.space} /> : null;

  if (page.spaces.length === 1) {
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

/** The first entries of an Actions menu in the mode: the page's space, and the way to change it. */
export function PageSpaceMenuHead() {
  const { page, t, choice, name } = usePageSpaceChoice();
  if (!page.on || page.spaces.length === 0) return null;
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

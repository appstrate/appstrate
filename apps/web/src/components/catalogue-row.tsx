// SPDX-License-Identifier: Apache-2.0

// The deeds on a catalogue package (`catalogueDeeds`), behind a row's "…" and the sheet's "Actions" menu.
import { useTranslation } from "react-i18next";
import type { LucideIcon } from "lucide-react";
import { Eye, Share2, X } from "lucide-react";
import { DropdownMenuItem, DropdownMenuSeparator } from "@appstrate/ui/components/dropdown-menu";
import { TableRowActions } from "./table-row-actions";
import type { CardItem } from "../lib/package-card-item";
import type { CatalogueDeeds } from "../lib/catalogue-gates";

interface CatalogueMenuProps {
  item: CardItem;
  deeds: CatalogueDeeds;
  onAccess: (item: CardItem) => void;
  /** Takes the package out of the current space (`deeds.revokeHere`). */
  onRevoke: (item: CardItem) => void;
}

/** The items, for whichever trigger holds them. */
export function CatalogueMenuItems({
  item,
  deeds,
  open,
  onAccess,
  onRevoke,
}: CatalogueMenuProps & {
  /**
   * The first item: the sheet from a row, the package's own page from the
   * sheet — absent when that page is not one the reader can open here.
   */
  open?: { label: string; icon: LucideIcon; onSelect: () => void };
}) {
  const { t } = useTranslation(["settings", "common"]);
  const OpenIcon = open?.icon;
  return (
    <>
      {open && OpenIcon && (
        <DropdownMenuItem onClick={open.onSelect}>
          <OpenIcon />
          {open.label}
        </DropdownMenuItem>
      )}
      {/* Activating is not here: it names its space, « Accès » decides it. */}
      {open && deeds.audience && <DropdownMenuSeparator />}
      {deeds.audience && (
        <DropdownMenuItem onClick={() => onAccess(item)}>
          <Share2 />
          {t("packages.access")}
        </DropdownMenuItem>
      )}
      {deeds.revokeHere && (
        <>
          <DropdownMenuSeparator />
          {/* Takes the package out of the current space, settings and schedules with it; other spaces: « Accès ». */}
          <DropdownMenuItem variant="destructive" onClick={() => onRevoke(item)}>
            <X />
            {t("catalogue.removeHere")}
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}

/** The row's "…": its first item opens the sheet. */
export function CatalogueRowMenu({
  isPending,
  onOpen,
  ...props
}: CatalogueMenuProps & { isPending: boolean; onOpen: (item: CardItem) => void }) {
  const { t } = useTranslation(["settings", "common"]);
  return (
    <TableRowActions
      menuLabel={t("catalogue.moreActions", { name: props.item.displayName })}
      isPending={isPending}
    >
      <CatalogueMenuItems
        {...props}
        open={{ label: t("catalogue.viewDetail"), icon: Eye, onSelect: () => onOpen(props.item) }}
      />
    </TableRowActions>
  );
}

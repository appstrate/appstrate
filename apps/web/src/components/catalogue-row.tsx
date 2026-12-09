// SPDX-License-Identifier: Apache-2.0

// The deeds on a catalogue package (`catalogueDeeds`), behind a row's "…" and the sheet's "Actions"
// menu: where the package goes (access, activation, owner), never what it does.
import { useTranslation } from "react-i18next";
import type { LucideIcon } from "lucide-react";
import { ArrowRightLeft, Eye, Share2, ToggleRight, X } from "lucide-react";
import { DropdownMenuItem, DropdownMenuSeparator } from "@appstrate/ui/components/dropdown-menu";
import { TableRowActions } from "./table-row-actions";
import type { CardItem } from "../lib/package-card-item";
import type { CatalogueDeeds } from "../lib/catalogue-deeds";

/** What each deed opens or does, for one package. */
export interface CatalogueActs {
  access: (item: CardItem) => void;
  activation: (item: CardItem) => void;
  moveHome: (item: CardItem) => void;
  /** Takes the package out of the current space (`deeds.revokeHere`). */
  revoke: (item: CardItem) => void;
}

interface CatalogueMenuProps {
  item: CardItem;
  deeds: CatalogueDeeds;
  acts: CatalogueActs;
}

/** The items, for whichever trigger holds them. */
export function CatalogueMenuItems({
  item,
  deeds,
  acts,
  open,
}: CatalogueMenuProps & {
  /**
   * The first item: the sheet from a row, the package's own page from the
   * sheet — absent when that page is not one the reader can open here.
   */
  open?: { label: string; icon: LucideIcon; onSelect: () => void };
}) {
  const { t } = useTranslation(["settings", "common"]);
  const OpenIcon = open?.icon;
  const governs = deeds.audience || deeds.activation || deeds.moveHome;
  return (
    <>
      {open && OpenIcon && (
        <DropdownMenuItem onClick={open.onSelect}>
          <OpenIcon />
          {open.label}
        </DropdownMenuItem>
      )}
      {open && governs && <DropdownMenuSeparator />}
      {deeds.audience && (
        <DropdownMenuItem onClick={() => acts.access(item)}>
          <Share2 />
          {t("packages.access")}
        </DropdownMenuItem>
      )}
      {deeds.activation && (
        <DropdownMenuItem onClick={() => acts.activation(item)}>
          <ToggleRight />
          {t("activation.manage")}
        </DropdownMenuItem>
      )}
      {deeds.moveHome && (
        <DropdownMenuItem onClick={() => acts.moveHome(item)}>
          <ArrowRightLeft />
          {t("packages.changeOwner")}
        </DropdownMenuItem>
      )}
      {deeds.revokeHere && (
        <>
          <DropdownMenuSeparator />
          {/* Takes the package out of the current space, settings and schedules with it; other spaces: « Accès ». */}
          <DropdownMenuItem variant="destructive" onClick={() => acts.revoke(item)}>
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

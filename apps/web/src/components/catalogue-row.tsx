// SPDX-License-Identifier: Apache-2.0

// The deeds on a catalogue package (`catalogueDeeds`), behind a row's "…": where the package goes
// (its owner, access and activation, in « Accès »), never what it does.
import { useTranslation } from "react-i18next";
import type { LucideIcon } from "lucide-react";
import { Eye, Share2 } from "lucide-react";
import { DropdownMenuItem, DropdownMenuSeparator } from "@appstrate/ui/components/dropdown-menu";
import { TableRowActions } from "./table-row-actions";
import type { CardItem } from "../lib/package-card-item";
import type { CatalogueDeeds } from "../lib/catalogue-deeds";

interface CatalogueMenuProps {
  item: CardItem;
  deeds: CatalogueDeeds;
  /** Opens « Accès » on the package. */
  onAccess: (item: CardItem) => void;
}

/** The items; the first opens the package's sheet. */
function CatalogueMenuItems({
  item,
  deeds,
  onAccess,
  open,
}: CatalogueMenuProps & { open: { label: string; icon: LucideIcon; onSelect: () => void } }) {
  const { t } = useTranslation(["settings", "common"]);
  const OpenIcon = open.icon;
  return (
    <>
      <DropdownMenuItem onClick={open.onSelect}>
        <OpenIcon />
        {open.label}
      </DropdownMenuItem>
      {deeds.audience && <DropdownMenuSeparator />}
      {deeds.audience && (
        <DropdownMenuItem onClick={() => onAccess(item)}>
          <Share2 />
          {t("packages.access")}
        </DropdownMenuItem>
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

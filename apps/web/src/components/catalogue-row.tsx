// SPDX-License-Identifier: Apache-2.0

// The deeds on a catalogue package (`catalogueDeeds`), behind a row's "…": where the package goes
// (its owner, access and activation, in « Accès »), never what it does.
import { useTranslation } from "react-i18next";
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

/** The row's "…": its first item opens the sheet, then « Accès » where the reader may set it. */
export function CatalogueRowMenu({
  item,
  deeds,
  onAccess,
  isPending,
  onOpen,
}: CatalogueMenuProps & { isPending: boolean; onOpen: (item: CardItem) => void }) {
  const { t } = useTranslation(["settings", "common"]);
  return (
    <TableRowActions
      menuLabel={t("catalogue.moreActions", { name: item.displayName })}
      isPending={isPending}
    >
      <DropdownMenuItem onClick={() => onOpen(item)}>
        <Eye />
        {t("catalogue.viewDetail")}
      </DropdownMenuItem>
      {deeds.audience && <DropdownMenuSeparator />}
      {deeds.audience && (
        <DropdownMenuItem onClick={() => onAccess(item)}>
          <Share2 />
          {t("packages.access")}
        </DropdownMenuItem>
      )}
    </TableRowActions>
  );
}

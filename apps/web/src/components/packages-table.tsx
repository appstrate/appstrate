// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { CollectionState } from "./collection";
import { DataTable, type DataColumn } from "./data-table";
import type { CardItem } from "../lib/package-card-item";
import { useSpaceLink } from "../hooks/use-current-space";
import { usePackagePagePath } from "../hooks/use-scope";

export function PackagesTable({
  tableId,
  items,
  columns,
  rowHref,
  rowAction,
  label,
  ...state
}: {
  tableId: string;
  items: CardItem[];
  /** The caller's columns, minus whatever the reader hid. */
  columns: DataColumn<CardItem>[];
  /** Where a row leads instead of its Studio page (the catalogue: the package's sheet). */
  rowHref?: (item: CardItem) => string | undefined;
  /** What a row does when `rowHref` gives it no address (the catalogue's spaces map: « Accès »). */
  rowAction?: (item: CardItem) => void;
  /** What the table lists, for assistive technology; a package list by default. */
  label?: string;
  /** `integrated` where the table already sits on a panel. */
} & CollectionState) {
  const { t } = useTranslation(["agents", "common"]);
  const linkInSpace = useSpaceLink();
  const packagePage = usePackagePagePath();

  // The same state `CardGrid` takes, forwarded whole: the two bodies answer it
  // through the same `collectionVerdict`, so a caller can hand either one the
  // same props and branch on nothing.
  return (
    <DataTable
      tableId={tableId}
      label={label ?? t("list.tableLabel")}
      columns={columns}
      rows={items}
      rowKey={(item) => item.id}
      rowHref={
        rowHref ??
        (rowAction
          ? undefined
          : (item) => linkInSpace(packagePage(item.type, item.id), item.spaceIds))
      }
      rowAction={rowAction}
      rowLabel={(item) => item.displayName}
      {...state}
    />
  );
}

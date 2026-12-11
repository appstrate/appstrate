// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { CollectionState } from "./collection";
import { DataTable, type DataColumn } from "./data-table";
import { packageRest } from "../lib/addresses";
import type { CardItem } from "../lib/package-card-item";
import { useSpaceLink } from "../hooks/use-current-space";
import { useStudioPath } from "../hooks/use-scope";

export function PackagesTable({
  tableId,
  items,
  columns,
  rowAction,
  label,
  ...state
}: {
  tableId: string;
  items: CardItem[];
  /** The caller's columns, minus whatever the reader hid. */
  columns: DataColumn<CardItem>[];
  /**
   * Read the package HERE rather than on its own page. The catalogue does
   * this: its page would throw away the panel and claim a space the package is
   * not in. When set it replaces the row's link, never doubles it.
   */
  rowAction?: (item: CardItem) => void;
  /** What the table lists, for assistive technology; a package list by default. */
  label?: string;
  /** `integrated` where the table already sits on a panel. */
} & CollectionState) {
  const { t } = useTranslation(["agents", "common"]);
  const linkInSpace = useSpaceLink();
  const studio = useStudioPath();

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
        rowAction
          ? undefined
          : (item) => linkInSpace(studio(packageRest(item.type, item.id)), item.spaceIds)
      }
      rowAction={rowAction}
      rowLabel={(item) => item.displayName}
      {...state}
    />
  );
}

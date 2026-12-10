// SPDX-License-Identifier: Apache-2.0

/**
 * The groups of a permission matrix, built once for every screen that draws one (the roles page's
 * all-roles matrix, « Mon accès »'s single column): the permissions by resource, in the catalogue's
 * words, then the Studio as its own last row.
 */
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import {
  groupPermissionsByResource,
  permissionLabel,
  permissionResourceLabel,
} from "../lib/permission-labels";
import { PermissionMark } from "./permission-mark";
import type { PermissionMatrix } from "./permission-matrix";

type Groups<Column extends string> = ComponentProps<typeof PermissionMatrix<Column>>["groups"];

export function usePermissionMatrixGroups<Column extends string>(
  permissions: readonly string[],
  granted: (permission: string, column: Column) => boolean,
  showsStudio: (column: Column) => boolean,
): Groups<Column> {
  const { t } = useTranslation(["settings", "common"]);
  return [
    ...groupPermissionsByResource(permissions).map(([resource, group]) => ({
      label: permissionResourceLabel(resource, t),
      rows: group.map((permission) => ({
        key: permission,
        label: permissionLabel(permission, t),
        title: permission,
        cell: (column: Column) => <PermissionMark granted={granted(permission, column)} />,
      })),
    })),
    {
      label: t("products.studio", { ns: "common" }),
      rows: [
        {
          key: "shows_studio",
          label: t("roles.showsStudio"),
          cell: (column: Column) => <PermissionMark granted={showsStudio(column)} />,
        },
      ],
    },
  ];
}

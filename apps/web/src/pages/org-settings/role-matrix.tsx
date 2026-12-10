// SPDX-License-Identifier: Apache-2.0

/**
 * Every space role against every permission. A MATRIX, not a list: a column is
 * another role, so dropping one for width would hide an answer; it scrolls with
 * the permission column pinned.
 */
import { useTranslation } from "react-i18next";
import { usePermissionMatrixGroups } from "../../components/permission-matrix-groups";
import { PermissionMatrix } from "../../components/permission-matrix";
import { catalogRoleLabel, useRoleVocabulary, type RoleObject } from "../../hooks/use-roles";

export function RoleMatrix({ roles }: { roles: RoleObject[] }) {
  const { t } = useTranslation(["settings", "common"]);
  const { data: vocabulary } = useRoleVocabulary();

  // Rows: the catalog once loaded; before that every permission some role holds (admin holds the
  // lot). The Studio is its own last row, read from `shows_studio`.
  const permissions = vocabulary
    ? vocabulary.flatMap((group) => group.permissions.map((entry) => entry.permission))
    : [...new Set(roles.flatMap((role) => role.permissions))].sort();
  const columnKey = (role: RoleObject) => role.id ?? role.key;
  const held = new Map(roles.map((role) => [columnKey(role), new Set(role.permissions)]));
  const showsStudio = new Map(roles.map((role) => [columnKey(role), role.shows_studio]));
  const firstCustom = roles.find((role) => role.kind === "custom");
  const groups = usePermissionMatrixGroups(
    permissions,
    (permission, column: string) => held.get(column)!.has(permission),
    (column) => showsStudio.get(column) === true,
  );

  return (
    <div className="flex flex-col gap-3">
      <p className="text-muted-foreground max-w-2xl text-sm leading-relaxed">
        {t("roles.matrixOrgNote")}
      </p>
      <PermissionMatrix
        ariaLabel={t("roles.matrixLabel")}
        firstHeader={t("roles.matrixPermission")}
        columns={roles.map((role) => ({
          key: columnKey(role),
          label: catalogRoleLabel(role, t),
          dividerBefore: role === firstCustom,
        }))}
        groups={groups}
      />
    </div>
  );
}

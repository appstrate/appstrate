// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Pencil, Trash2, TriangleAlert } from "lucide-react";
import type { DataColumn } from "../data-table";
import { rowActionsColumn } from "../row-actions-column";
import { TableRowActions } from "../table-row-actions";
import { CellText } from "../table-cells";
import { scopeLabels } from "../integration-connect/scope-labels";
import type { IntegrationManifestView } from "../../hooks/use-integrations";
import type { IntegrationScopeSet } from "../../hooks/use-scope-sets";

/**
 * The permission set column set: its name over its description, the permissions it suggests
 * (a line when the integration no longer offers some of them) and the row's menu.
 */
export function useScopeSetColumns({
  manifest,
  authKey,
  pendingId,
  onEdit,
  onDelete,
}: {
  /** Names the scopes by the auth's `scope_catalog`. */
  manifest: IntegrationManifestView;
  authKey: string;
  /** The row with a write in flight. */
  pendingId: string | null;
  onEdit: (set: IntegrationScopeSet) => void;
  onDelete: (set: IntegrationScopeSet) => void;
}): DataColumn<IntegrationScopeSet>[] {
  const { t } = useTranslation("settings");
  return [
    {
      id: "name",
      header: t("integration.scopeSets.name"),
      width: 200,
      elastic: true,
      cell: (set) => (
        <div className="min-w-0">
          <CellText strong title={set.name}>
            {set.name}
          </CellText>
          {set.description && <CellText title={set.description}>{set.description}</CellText>}
        </div>
      ),
    },
    {
      id: "scopes",
      header: t("integration.scopeSets.permissions"),
      width: 240,
      elastic: true,
      cell: (set) => {
        const text = scopeLabels(manifest, authKey, set.scopes).join(", ");
        return (
          <div className="min-w-0">
            <CellText title={text}>{text}</CellText>
            {set.unknown_scopes.length > 0 && (
              // Said in text beside its icon, like a model's unpriced mark: no hover needed.
              <span
                className="text-warning flex min-w-0 items-center gap-1 text-xs"
                data-testid={`scope-set-unknown-${set.id}`}
              >
                <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate">{t("integration.scopeSets.unknownScopes")}</span>
              </span>
            )}
          </div>
        );
      },
    },
    rowActionsColumn((set) => (
      <TableRowActions
        menuLabel={t("providers.moreActions", { name: set.name })}
        isPending={pendingId === set.id}
        actions={[
          {
            id: "edit",
            label: t("integration.scopeSets.edit"),
            icon: Pencil,
            onSelect: () => onEdit(set),
            testId: `scope-set-edit-${set.id}`,
          },
          {
            id: "delete",
            label: t("integration.scopeSets.delete"),
            icon: Trash2,
            onSelect: () => onDelete(set),
            destructive: true,
            testId: `scope-set-delete-${set.id}`,
          },
        ]}
      />
    )),
  ];
}

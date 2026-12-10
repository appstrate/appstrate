// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ListChecks, Plus } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { ConfirmModal } from "../confirm-modal";
import { DataTable } from "../data-table";
import { EmptyState, EmptyStateAction } from "../page-states";
import type { MenuAction } from "../../lib/menu-action";
import { splitPackageRef } from "../../lib/package-paths";
import { TOOLBAR_ACTION } from "../../lib/toolbar-button";
import { usePermissions } from "../../hooks/use-permissions";
import { authMethodLabel } from "../../lib/integration-presentation";
import type { IntegrationDetailWire } from "../../hooks/use-integrations";
import {
  useDeleteScopeSet,
  useOrgScopeSets,
  type IntegrationScopeSet,
} from "../../hooks/use-scope-sets";
import { scopeChoiceFor, type ScopeTarget } from "./connect-scope-choice";
import { ScopeSetEditorModal } from "./scope-set-editor";
import { useScopeSetColumns } from "./scope-set-columns";

/**
 * Paramètres › Règles de connexion: the organization's permission sets, one table per oauth2
 * auth with permissions to choose from, for its integration admins. Several such auths name
 * theirs in the heading.
 */
export function ScopeSetsSection({
  packageId,
  detail,
}: {
  packageId: string;
  detail: IntegrationDetailWire;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  if (!can("org-integrations:configure")) return null;
  const targets = detail.auths.flatMap((status) => {
    const authDecl = detail.manifest.auths?.[status.auth_key];
    const choice = status.type === "oauth2" && authDecl ? scopeChoiceFor(authDecl) : null;
    return choice ? [{ status, choice }] : [];
  });
  if (targets.length === 0) return null;
  return (
    <div className="flex flex-col gap-8">
      {targets.map(({ status, choice }) => (
        <ScopeSetsTable
          key={status.auth_key}
          authLabel={
            targets.length > 1
              ? authMethodLabel(status, detail.auths, t(`integration.auth.type.${status.type}`))
              : null
          }
          target={{
            packageId,
            authKey: status.auth_key,
            manifest: detail.manifest,
            choice,
            tools: detail.tool_catalog ?? [],
          }}
        />
      ))}
    </div>
  );
}

function ScopeSetsTable({ target, authLabel }: { target: ScopeTarget; authLabel: string | null }) {
  const { t } = useTranslation(["settings", "common"]);
  const { packageId, authKey } = target;
  const list = useOrgScopeSets(packageId, authKey);
  const remove = useDeleteScopeSet();
  // `null`: closed; `"new"`: the creation; a set: its edition.
  const [editing, setEditing] = useState<IntegrationScopeSet | "new" | null>(null);
  const [deleting, setDeleting] = useState<IntegrationScopeSet | null>(null);
  const columns = useScopeSetColumns({
    manifest: target.manifest,
    authKey,
    pendingId: remove.isPending ? (deleting?.id ?? null) : null,
    onEdit: setEditing,
    onDelete: setDeleting,
  });

  // One deed, drawn in the section's header and in its empty list.
  const create: MenuAction = {
    id: "new-scope-set",
    label: t("integration.scopeSets.new"),
    icon: Plus,
    onSelect: () => setEditing("new"),
  };

  return (
    <div data-testid={`scope-sets-list-${authKey}`}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">
          {authLabel
            ? `${t("integration.scopeSets.title")} · ${authLabel}`
            : t("integration.scopeSets.title")}
        </h4>
        <Button
          type="button"
          variant="outline"
          className={TOOLBAR_ACTION}
          data-testid={`scope-set-new-${authKey}`}
          onClick={create.onSelect}
        >
          <Plus />
          {create.label}
        </Button>
      </div>
      <p className="text-muted-foreground mb-3 text-sm">{t("integration.scopeSets.help")}</p>
      <DataTable
        tableId="integration-scope-sets"
        label={t("integration.scopeSets.title")}
        columns={columns}
        rows={list.data ?? []}
        rowKey={(set) => set.id}
        rowAction={setEditing}
        isLoading={list.isLoading}
        failure={list.error}
        empty={
          <EmptyState message={t("integration.scopeSets.empty")} icon={ListChecks} compact>
            <EmptyStateAction action={create} />
          </EmptyState>
        }
      />
      {editing && (
        <ScopeSetEditorModal
          key={editing === "new" ? "new" : editing.id}
          target={target}
          set={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmModal
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={t("integration.scopeSets.deleteTitle")}
        description={t("integration.scopeSets.deleteConfirm", { name: deleting?.name ?? "" })}
        confirmLabel={t("common:btn.delete")}
        isPending={remove.isPending}
        onConfirm={() => {
          if (!deleting) return;
          remove.mutate(
            {
              params: { path: { ...splitPackageRef(packageId), scopeSetId: deleting.id } },
            },
            { onSuccess: () => setDeleting(null) },
          );
        }}
      />
    </div>
  );
}

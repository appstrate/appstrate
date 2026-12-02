// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ListChecks, Plus } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { ConfirmModal } from "../confirm-modal";
import { DataTable } from "../data-table";
import { EmptyState } from "../page-states";
import { splitPackageRef } from "../../lib/package-paths";
import { usePermissions } from "../../hooks/use-permissions";
import { useIntegrationDetail, type IntegrationManifestAuth } from "../../hooks/use-integrations";
import {
  useDeleteScopeSet,
  useOrgScopeSets,
  type IntegrationScopeSet,
} from "../../hooks/use-scope-sets";
import { scopeChoiceFor, type ScopeTarget } from "./connect-scope-choice";
import { ScopeSetEditorModal } from "./scope-set-editor";
import { useScopeSetColumns } from "./scope-set-columns";

/**
 * The organization's permission sets of one auth, for its integration admins: only an oauth2
 * auth with permissions to choose from has any.
 */
export function ScopeSetsSection({
  packageId,
  authKey,
  authDecl,
}: {
  packageId: string;
  authKey: string;
  authDecl: IntegrationManifestAuth;
}) {
  const { can } = usePermissions();
  const allowed = can("org-integrations:configure");
  const { data: detail } = useIntegrationDetail(allowed ? packageId : undefined);
  const choice = scopeChoiceFor(authDecl);
  if (!allowed || !choice || !detail) return null;
  return (
    <ScopeSetsTable
      target={{
        packageId,
        authKey,
        manifest: detail.manifest,
        choice,
        tools: detail.tool_catalog ?? [],
      }}
    />
  );
}

function ScopeSetsTable({ target }: { target: ScopeTarget }) {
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

  // The header's button and the empty list's are the same action; only the header's carries the
  // test id and the compact size.
  const newSet = (inEmpty: boolean) => (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className={inEmpty ? undefined : "h-7 text-xs"}
      data-testid={inEmpty ? undefined : `scope-set-new-${authKey}`}
      onClick={() => setEditing("new")}
    >
      <Plus />
      {t("integration.scopeSets.new")}
    </Button>
  );

  return (
    <div className="mt-6 mb-3" data-testid={`scope-sets-list-${authKey}`}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("integration.scopeSets.title")}</h4>
        {newSet(false)}
      </div>
      <p className="text-muted-foreground mb-3 text-sm">{t("integration.scopeSets.help")}</p>
      <DataTable
        tableId="integration-scope-sets"
        label={t("integration.scopeSets.title")}
        columns={columns}
        rows={list.data ?? []}
        rowKey={(set) => set.id}
        isLoading={list.isLoading}
        failure={list.error}
        empty={
          <EmptyState message={t("integration.scopeSets.empty")} icon={ListChecks} compact>
            {newSet(true)}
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

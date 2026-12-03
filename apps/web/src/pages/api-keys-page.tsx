// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, KeyRound, Plus } from "lucide-react";
import { usePermissions } from "../hooks/use-permissions";
import { ConfirmModal } from "../components/confirm-modal";
import { useCurrentSpaceId } from "../hooks/use-current-space";
import {
  useApiKeys,
  useAvailableScopes,
  useRevokeApiKey,
  type ApiKeyInfo,
} from "../hooks/use-api-keys";
import { EmptyState, EmptyStateAction, NoMatchState } from "../components/page-states";
import { ListFooter, ListToolbar } from "../components/list-toolbar";
import { useListParams } from "../lib/list-params";
import { useSearchPlaceholder } from "../lib/search-placeholder";
import { matchesSearch } from "../lib/strings";
import { DataTable } from "../components/data-table";
import { SettingsPageActions } from "../components/settings/settings-page-actions";
import type { MenuAction } from "../lib/menu-action";
import { ApiKeyCreateModal } from "../components/api-key-create-modal";
import { useApiKeyColumns } from "./api-key-columns";

/** The search is this page's only list parameter. */
const NO_FILTERS: readonly string[] = [];

export function ApiKeysPage() {
  const { t } = useTranslation(["settings", "common"]);
  const { can } = usePermissions();
  const canCreate = can("api-keys:create");
  const spaceId = useCurrentSpaceId();
  const { data: apiKeys, isLoading, error } = useApiKeys();
  const { data: availableScopes } = useAvailableScopes();
  const list = useListParams(NO_FILTERS);
  const searchPlaceholder = useSearchPlaceholder(t("settings:orgSettings.tabApiKeys"));
  const shownKeys = (apiKeys ?? []).filter((key) =>
    matchesSearch(list.search, [key.name, key.keyPrefix]),
  );
  const revokeApiKeyMutation = useRevokeApiKey();
  const [creating, setCreating] = useState(false);
  const [confirmState, setConfirmState] = useState<{ id: string; label: string } | null>(null);

  const create: MenuAction = {
    id: "create",
    icon: Plus,
    label: t("settings:apiKeys.createBtn"),
    onSelect: () => setCreating(true),
    hidden: !canCreate,
  };

  const handleRevoke = (key: ApiKeyInfo) => {
    setConfirmState({ id: key.id, label: key.name });
  };
  const columns = useApiKeyColumns({
    availableScopes,
    revokingKeyId: revokeApiKeyMutation.isPending ? (confirmState?.id ?? null) : null,
    onRevoke: can("api-keys:revoke") ? handleRevoke : undefined,
  });

  if (!spaceId) return <EmptyState message={t("spaces.noSpaceSelected")} icon={KeyRound} />;

  return (
    <div>
      <SettingsPageActions
        primary={create}
        actions={[
          {
            id: "api-docs",
            icon: ExternalLink,
            label: t("common:userMenu.apiDocs"),
            href: "/api/docs",
          },
        ]}
      />

      <ListToolbar
        search={{
          value: list.search,
          onChange: list.setSearch,
          placeholder: searchPlaceholder,
        }}
      />

      <DataTable
        tableId="api-keys"
        label={t("settings:orgSettings.tabApiKeys")}
        columns={columns}
        rows={shownKeys}
        rowKey={(key) => key.id}
        isLoading={isLoading}
        failure={error}
        empty={
          list.search ? (
            <NoMatchState message={t("settings:apiKeys.noMatch")} onReset={list.reset} />
          ) : (
            <EmptyState
              message={t("settings:apiKeys.empty")}
              hint={t("settings:apiKeys.emptyHint")}
              icon={KeyRound}
              compact
            >
              <EmptyStateAction action={create} />
            </EmptyState>
          )
        }
      />
      <ListFooter
        count={
          isLoading || error
            ? undefined
            : t("list.count", { ns: "agents", count: shownKeys.length })
        }
      />

      {creating && canCreate && <ApiKeyCreateModal onClose={() => setCreating(false)} />}

      <ConfirmModal
        open={!!confirmState}
        onClose={() => setConfirmState(null)}
        title={t("settings:apiKeys.revokeTitle")}
        confirmLabel={t("settings:devices.revoke")}
        description={t("settings:apiKeys.revokeConfirm", { name: confirmState?.label })}
        isPending={revokeApiKeyMutation.isPending}
        onConfirm={() => {
          if (!confirmState) return;
          revokeApiKeyMutation.mutate(
            { params: { path: { id: confirmState.id } } },
            {
              onSuccess: () => setConfirmState(null),
            },
          );
        }}
      />
    </div>
  );
}

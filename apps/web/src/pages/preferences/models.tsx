// SPDX-License-Identifier: Apache-2.0

/**
 * Preferences › Models: the organization's configurations, one row each, in one of the three
 * states of `personalServing`. A personal connection left on a configuration the organization
 * provides is « Inutilisée », and its row offers to delete it.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { KeyRound, Trash2 } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@appstrate/ui/components/item";
import { DeleteKeyConfirm } from "../../components/delete-key-confirm";
import {
  CredentialFormModal,
  type ConnectionFormTarget,
} from "../../components/credential-form-modal";
import { InlineEditableLabel } from "../../components/inline-editable-label";
import { ModelsPageSkeleton } from "../../components/loading-skeletons";
import { ConnectButton } from "../../components/model-configs/connect-menu";
import { ConfigLogo, ConfigStateBadge } from "../../components/model-configs/model-config-row";
import { connectionActions } from "../../components/model-configs/connection-actions";
import {
  MODEL_ROW_ACTIONS,
  MODEL_ROW_ITEM,
  MODEL_ROW_MENUS,
} from "../../components/model-configs/row-layout";
import { EmptyState, ErrorState } from "../../components/page-states";
import type { MenuAction } from "../../lib/menu-action";
import { TableRowActions } from "../../components/table-row-actions";
import { useModelConfigs } from "../../hooks/use-model-configs";
import {
  useModelProviderCredentials,
  useProvidersRegistry,
  useRenameModelProviderCredential,
  useSuspendModelProviderCredential,
  type ModelProviderCredentialInfo,
  type ProviderRegistryEntry,
} from "../../hooks/use-model-provider-credentials";
import { usePermissions } from "../../hooks/use-permissions";
import {
  connectChoices,
  hasChoices,
  personalServing,
  type ConfigState,
  type ConnectChoice,
  type ModelConfigInfo,
} from "../../lib/model-configs";
import { ownPersonalCredentials } from "../../lib/personal-model-credentials";
import { getProviderById } from "../../lib/provider-registry-helpers";
import { authStore } from "../../stores/auth-store";

export function PreferencesModelsPage() {
  const { t } = useTranslation(["settings", "common"]);
  const { can } = usePermissions();
  const userId = useStore(authStore, (s) => s.user?.id);
  const canConnect = can("model-provider-credentials:connect");

  const configsQuery = useModelConfigs();
  const credentialsQuery = useModelProviderCredentials();
  const registryQuery = useProvidersRegistry();
  const registry = registryQuery.data;
  const renameCredential = useRenameModelProviderCredential();
  const suspendCredential = useSuspendModelProviderCredential();

  const [connecting, setConnecting] = useState<ConnectionFormTarget | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ModelProviderCredentialInfo | null>(null);

  const own = ownPersonalCredentials(credentialsQuery.data ?? [], userId);
  const configs = configsQuery.data;
  const error = configsQuery.error ?? credentialsQuery.error ?? registryQuery.error;
  // Drawn before the caller's connections, a row would offer « Connecter » to one who has one.
  const loading = !configs || credentialsQuery.isLoading || registryQuery.isLoading;

  return (
    <>
      {/* The skeleton carries the intro line itself: the page and its fallback stay one shape. */}
      {(!loading || error) && (
        <p className="text-muted-foreground mb-4 text-sm">{t("modelConfigs.preferences.intro")}</p>
      )}

      {error ? (
        <ErrorState error={error} />
      ) : !configs || loading ? (
        <ModelsPageSkeleton withDefault={false} />
      ) : configs.length === 0 ? (
        <EmptyState icon={KeyRound} message={t("modelConfigs.preferences.empty")} />
      ) : (
        <div className="flex flex-col gap-2">
          {configs.map((config) => {
            const choices = connectChoices(
              config,
              registry ?? [],
              { org: false, personal: canConnect },
              own,
            );
            return (
              <PersonalConfigRow
                key={config.id}
                config={config}
                provider={getProviderById(config.provider_id, registry ?? [])}
                own={own}
                canConnect={canConnect}
                choices={choices}
                onConnect={() => {
                  // The button is offered only with a way to connect.
                  if (hasChoices(choices)) setConnecting({ kind: "create", config, choices });
                }}
                onRename={renameCredential}
                onReplace={(credential) => setConnecting({ kind: "edit", credential })}
                onSuspend={suspendCredential}
                onDelete={setConfirmDelete}
              />
            );
          })}
        </div>
      )}

      {connecting && (
        <CredentialFormModal target={connecting} onClose={() => setConnecting(null)} />
      )}

      {confirmDelete && (
        <DeleteKeyConfirm credential={confirmDelete} onClose={() => setConfirmDelete(null)} />
      )}
    </>
  );
}

function PersonalConfigRow({
  config,
  provider,
  own,
  canConnect,
  choices,
  onConnect,
  onRename,
  onReplace,
  onSuspend,
  onDelete,
}: {
  config: ModelConfigInfo;
  provider: ProviderRegistryEntry | undefined;
  own: readonly ModelProviderCredentialInfo[];
  /** `model-provider-credentials:connect`: the caller may bring their own connection. */
  canConnect: boolean;
  choices: readonly ConnectChoice[];
  /** Open the connect step on `choices`. */
  onConnect: () => void;
  onRename: (credential: ModelProviderCredentialInfo, label: string) => Promise<void>;
  onReplace: (credential: ModelProviderCredentialInfo) => void;
  onSuspend: (credential: ModelProviderCredentialInfo, suspended: boolean) => void;
  onDelete: (credential: ModelProviderCredentialInfo) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [renaming, setRenaming] = useState(false);
  const serving = personalServing(config, own);
  const mine = serving.by === "mine" ? serving.connection : null;
  const unused = serving.by === "org" ? serving.unused : [];
  const badge: ConfigState | null =
    serving.by === "org"
      ? serving.state === "active"
        ? null
        : serving.state
      : serving.by === "mine"
        ? serving.state
        : "connect";
  // `mine` and `unused` never coexist: one menu.
  const actions: MenuAction[] = mine
    ? connectionActions(t, mine, {
        onRename: () => setRenaming(true),
        onReplace,
        onSuspend,
        onDelete,
      })
    : unused.map((credential) => ({
        id: `delete-${credential.id}`,
        icon: Trash2,
        label: t("modelConfigs.preferences.deleteUnused", { label: credential.label }),
        onSelect: () => onDelete(credential),
        destructive: true,
        hidden: !credential.allowed_actions.includes("delete"),
      }));

  const description =
    serving.by === "mine"
      ? t("modelConfigs.preferences.servedByMine", {
          account: serving.connection.oauth_email ?? serving.connection.label,
        })
      : serving.by === "org"
        ? t(ORG_SERVING[serving.state])
        : t(
            canConnect
              ? "modelConfigs.preferences.servedByNone"
              : "modelConfigs.preferences.servedByNoneAskAdmin",
          );

  return (
    <div className="@container/row" data-row>
      <Item variant="outline" size="sm" className={MODEL_ROW_ITEM}>
        <ConfigLogo provider={provider} />
        <ItemContent className="min-w-0">
          <ItemTitle className="max-w-full min-w-0">
            <span className="truncate" title={config.label}>
              {config.label}
            </span>
          </ItemTitle>
          {/* The editor is a block: never inside the description's <p>. */}
          {mine && renaming ? (
            <InlineEditableLabel
              value={mine.label}
              editable={mine.allowed_actions.includes("edit")}
              editing={renaming}
              onEditingChange={setRenaming}
              onSave={(label) => onRename(mine, label)}
            />
          ) : (
            <ItemDescription>{description}</ItemDescription>
          )}
          {unused.length > 0 && (
            <ItemDescription>
              {t("modelConfigs.preferences.unused", {
                count: unused.length,
                labels: unused.map((c) => c.label).join(", "),
              })}
            </ItemDescription>
          )}
        </ItemContent>
        <ItemActions className={MODEL_ROW_ACTIONS}>
          {badge && <ConfigStateBadge state={badge} />}
          {unused.length > 0 && (
            <Badge variant="secondary">{t("modelConfigs.connections.unused")}</Badge>
          )}
          {serving.by === "none" && choices.length > 0 && <ConnectButton onConnect={onConnect} />}
          {actions.length > 0 && (
            <div className={MODEL_ROW_MENUS}>
              <TableRowActions
                menuLabel={
                  mine
                    ? t("modelConfigs.connections.menu", { label: mine.label })
                    : t("modelConfigs.menu", { label: config.label })
                }
                renaming={renaming}
                actions={actions}
              />
            </div>
          )}
        </ItemActions>
      </Item>
    </div>
  );
}

/** What a configuration the organization provides says, by the state of its connection. */
const ORG_SERVING: Record<ConfigState, string> = {
  active: "modelConfigs.preferences.servedByOrg",
  connect: "modelConfigs.preferences.servedByOrgMissing",
  reconnect: "modelConfigs.preferences.servedByOrgDead",
  suspended: "modelConfigs.preferences.servedByOrgSuspended",
};

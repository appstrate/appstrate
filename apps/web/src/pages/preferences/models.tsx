// SPDX-License-Identifier: Apache-2.0

/**
 * Preferences › Models: the organization's configurations, one row each, in one of three states
 * (`personalServing`): « Fourni par l'organisation » (nothing to do; the state badge when its
 * connection is missing or dead), « Ma connexion · <account> » (its menu), or « À connecter »
 * with « Connecter » (a configuration each member provides, the caller's own connection missing;
 * why not, for a caller who may not connect). A personal connection left on a configuration the
 * organization provides serves nothing: « Inutilisée », and its row offers to delete each one.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { KeyRound, Pencil, RefreshCw, Trash2 } from "lucide-react";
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
import { ConnectMenu } from "../../components/model-configs/connect-menu";
import { ConfigLogo, ConfigStateBadge } from "../../components/model-configs/model-config-row";
import {
  MODEL_ROW_ACTIONS,
  MODEL_ROW_ITEM,
  MODEL_ROW_MENUS,
} from "../../components/model-configs/row-layout";
import { EmptyState, ErrorState } from "../../components/page-states";
import { TableRowActions } from "../../components/table-row-actions";
import { useModelConfigs } from "../../hooks/use-model-configs";
import {
  useModelProviderCredentials,
  useProvidersRegistry,
  useUpdateModelProviderCredential,
  type ModelProviderCredentialInfo,
  type ProviderRegistryEntry,
} from "../../hooks/use-model-provider-credentials";
import { usePermissions } from "../../hooks/use-permissions";
import {
  connectChoices,
  connectionLabelBody,
  personalServing,
  type ConfigState,
  type ConnectChoice,
  type ModelConfigInfo,
} from "../../lib/model-configs";
import { ownPersonalCredentials } from "../../lib/personal-model-credentials";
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
  const updateCredential = useUpdateModelProviderCredential();

  const [connecting, setConnecting] = useState<ConnectionFormTarget | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ModelProviderCredentialInfo | null>(null);

  const own = ownPersonalCredentials(credentialsQuery.data ?? [], userId);
  const configs = configsQuery.data;
  const error = configsQuery.error ?? credentialsQuery.error ?? registryQuery.error;
  // A row drawn before the caller's connections and the registry would offer « Connecter » to
  // someone who already has a connection.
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
          {configs.map((config) => (
            <PersonalConfigRow
              key={config.id}
              config={config}
              provider={registry?.find((p) => p.providerId === config.provider_id)}
              own={own}
              canConnect={canConnect}
              choices={connectChoices(
                config,
                registry ?? [],
                { org: false, personal: canConnect },
                own,
              )}
              onConnect={(choice) =>
                setConnecting({
                  kind: "create",
                  config,
                  provider: choice.provider,
                  ownerType: "user",
                })
              }
              onRename={async (credential, label) => {
                // A refusal is toasted by the mutation cache; the rejection keeps the label typed.
                await updateCredential.mutateAsync({
                  params: { path: { id: credential.id } },
                  body: connectionLabelBody(label),
                });
              }}
              onReplace={(credential) => setConnecting({ kind: "edit", credential })}
              onDelete={setConfirmDelete}
            />
          ))}
        </div>
      )}

      {connecting && (
        <CredentialFormModal
          key={connecting.kind === "edit" ? connecting.credential.id : connecting.config.id}
          target={connecting}
          onClose={() => setConnecting(null)}
        />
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
  onDelete,
}: {
  config: ModelConfigInfo;
  provider: ProviderRegistryEntry | undefined;
  own: readonly ModelProviderCredentialInfo[];
  /** `model-provider-credentials:connect`: the caller may bring their own connection. */
  canConnect: boolean;
  choices: readonly ConnectChoice[];
  onConnect: (choice: ConnectChoice) => void;
  onRename: (credential: ModelProviderCredentialInfo, label: string) => Promise<void>;
  onReplace: (credential: ModelProviderCredentialInfo) => void;
  onDelete: (credential: ModelProviderCredentialInfo) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [renaming, setRenaming] = useState(false);
  const serving = personalServing(config, own);
  const mine = serving.by === "mine" ? serving.connection : null;
  const allowed = new Set(mine?.allowed_actions ?? []);
  const subscription = mine?.authMode === "oauth2";
  const unused = serving.by === "org" ? serving.unused : [];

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
    // The container the row's layout answers to: its own width, not the screen's.
    <div className="@container/row" data-row>
      <Item variant="outline" size="sm" className={MODEL_ROW_ITEM}>
        <ConfigLogo provider={provider} />
        <ItemContent className="min-w-0">
          <ItemTitle className="max-w-full min-w-0">
            <span className="truncate" title={config.label}>
              {config.label}
            </span>
          </ItemTitle>
          <ItemDescription>
            {mine && renaming ? (
              <InlineEditableLabel
                value={mine.label}
                editable={allowed.has("edit")}
                editing={renaming}
                onEditingChange={setRenaming}
                onSave={(label) => onRename(mine, label)}
              />
            ) : (
              description
            )}
          </ItemDescription>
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
          {serving.by === "org" && serving.state !== "active" && (
            <ConfigStateBadge state={serving.state} />
          )}
          {unused.length > 0 && (
            <Badge variant="secondary">{t("modelConfigs.connections.unused")}</Badge>
          )}
          {serving.by === "mine" && <ConfigStateBadge state={serving.state} />}
          {serving.by === "none" && (
            <>
              <ConfigStateBadge state="connect" />
              <ConnectMenu
                choices={choices}
                label={t("modelConfigs.connect.action")}
                onPick={onConnect}
              />
            </>
          )}
          {mine && (
            <div className={MODEL_ROW_MENUS}>
              <TableRowActions
                menuLabel={t("modelConfigs.connections.menu", { label: mine.label })}
                renaming={renaming}
                actions={[
                  {
                    id: "rename",
                    icon: Pencil,
                    label: t("btn.rename", { ns: "common" }),
                    onSelect: () => setRenaming(true),
                    hidden: !allowed.has("edit"),
                  },
                  {
                    id: "replace",
                    icon: subscription ? RefreshCw : KeyRound,
                    label: subscription
                      ? t("modelConfigs.connect.reconnect")
                      : t("credentials.edit"),
                    onSelect: () => onReplace(mine),
                    hidden: subscription ? !allowed.has("reconnect") : !allowed.has("edit"),
                  },
                  {
                    id: "delete",
                    icon: Trash2,
                    label: t("btn.delete", { ns: "common" }),
                    onSelect: () => onDelete(mine),
                    destructive: true,
                    hidden: !allowed.has("delete"),
                  },
                ]}
              />
            </div>
          )}
          {unused.length > 0 && (
            <div className={MODEL_ROW_MENUS}>
              <TableRowActions
                menuLabel={t("modelConfigs.menu", { label: config.label })}
                actions={unused.map((credential) => ({
                  id: `delete-${credential.id}`,
                  icon: Trash2,
                  label: t("modelConfigs.preferences.deleteUnused", { label: credential.label }),
                  onSelect: () => onDelete(credential),
                  destructive: true,
                  hidden: !credential.allowed_actions.includes("delete"),
                }))}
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
};

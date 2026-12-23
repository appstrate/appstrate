// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  useSpaceClientLists,
  type IntegrationDetailWire,
  type IntegrationAuthStatus,
} from "../../hooks/use-integrations";
import { usePermissions } from "../../hooks/use-permissions";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { clientChoiceOffered, clientChoiceOptions } from "../../lib/integration-client-choice";
import { CONNECT_SCOPES_COMPANIONS, CONNECT_SCOPES_PARAM } from "../../lib/connect-request-params";
import { connectPopupInput, scopeChoiceFor } from "../integration-detail/connect-scope-choice";
import { ConnectScopesModal } from "../integration-detail/connect-scopes-dialog";
import type { AddConnectionFlow, AddProps } from "./add-integration-connection";
import { connectableAuthKeys } from "./connectable-auth-keys";
import { OAuthClientChoiceModal } from "./oauth-client-choice-modal";
import { useHostedConnectPopup } from "./use-hosted-connect-popup";

/**
 * « Ajouter une connexion » for the caller: what they may do (`integrations:connect` /
 * `integrations:configure`) and whether the block of the space or of the organization binds them
 * (`user_connections_blocked`, the server's verdict), read once for every place that offers it (the integration page, the integration
 * wizard). The caller renders its `dialogs` once, so a connection request's invitation opens them
 * from any tab. Not `enabled` (the integration is not active in the working space), it offers
 * nothing.
 */
export function useIntegrationAddConnection({
  packageId,
  detail,
  onConfigure,
  enabled,
  pending = false,
}: {
  packageId: string;
  /** The working space's detail, where the connection is made; unread, nothing is offered. */
  detail: IntegrationDetailWire | undefined;
  onConfigure: (authKey?: string) => void;
  enabled: boolean;
  /** `detail` and `enabled` are still being read. */
  pending?: boolean;
}) {
  const { t } = useTranslation("settings");
  const { can, ready } = usePermissions();
  const canConfigure = can("integrations:configure");
  const canConnect = can("integrations:connect");
  // A connect would answer 403 `connection_blocked_by_admin`.
  const blockedByAdmin = !!detail?.user_connections_blocked;
  return useAddConnection({
    enabled: enabled && (canConfigure || canConnect),
    pending: pending || !ready,
    packageId,
    detail,
    onConfigure,
    canConfigure,
    canConnect,
    blockedReason: blockedByAdmin ? t("integration.auth.blockedByAdminHint") : undefined,
  });
}

/**
 * The connect flow of one integration, run once for every add action that starts it (a page's
 * header and its empty connections list): `flow` goes to each `AddConnectionAction`, `dialogs` is
 * rendered once by the caller. Single action for an integration; only genuinely multi-auth
 * packages need a picker. An oauth2 method with a `scope_catalog` asks which permissions to request
 * first, in a modal (`?connectScopes=<method>`). Someone who manages the space's OAuth clients,
 * with two or more to pick from, is asked which client: in that modal when it opens, else in a
 * dialog of its own; any other connects through the space's default, and an auth whose default
 * does not resolve is refused with the reason. Without a `detail` or not `enabled`, `flow` is null
 * and no dialog opens; the modal's address is refused then, but kept while that is `pending`.
 */
export function useAddConnection({
  enabled,
  pending = false,
  detail,
  ...props
}: Omit<AddProps, "detail"> & {
  detail: IntegrationDetailWire | undefined;
  enabled: boolean;
  pending?: boolean;
}): { flow: AddConnectionFlow | null; dialogs: ReactNode } {
  const { packageId } = props;
  const target = enabled ? detail : undefined;
  const auths = target?.auths ?? [];
  const modal = useUrlModalTarget(
    CONNECT_SCOPES_PARAM,
    pending ? undefined : auths,
    (auth) => auth.auth_key,
    { companions: CONNECT_SCOPES_COMPANIONS },
  );
  const { openPopup, isPending } = useHostedConnectPopup();
  const mayChooseClient = usePermissions().can("integrations:configure");
  // Someone who may choose picks from the list; anyone else connects through its `default`.
  const clientLists = useSpaceClientLists(
    packageId,
    auths
      .filter((auth) => auth.type === "oauth2" && !auth.client_auto_provisioned)
      .map((auth) => auth.auth_key),
  );
  const [choosingClient, setChoosingClient] = useState<IntegrationAuthStatus | null>(null);
  /** The clients to ask about before connecting through `auth`; null for the one-click flow. */
  const clientChoiceFor = (auth: IntegrationAuthStatus) => {
    const list = clientLists.lists[auth.auth_key];
    if (!list) return null;
    const options = clientChoiceOptions(list);
    return clientChoiceOffered({
      mayChoose: mayChooseClient,
      oauth2: auth.type === "oauth2",
      autoProvisioned: auth.client_auto_provisioned,
      choices: options.choices,
    })
      ? options
      : null;
  };
  /** The server refuses the connect: no default resolves here and the caller is not asked to pick. */
  const noDefault = (auth: IntegrationAuthStatus) =>
    clientLists.lists[auth.auth_key]?.default === null && !clientChoiceFor(auth);
  const popupInput = (auth: IntegrationAuthStatus) =>
    connectPopupInput({ packageId, authKey: auth.auth_key, choice: null }, []);
  const choosingOptions = choosingClient && clientChoiceFor(choosingClient);
  const asked = modal.target;
  const choice = asked && target && scopeChoiceFor(target.manifest.auths?.[asked.auth_key]);
  const dialogs = (
    <>
      {choosingClient && choosingOptions && (
        <OAuthClientChoiceModal
          options={choosingOptions}
          onClose={() => setChoosingClient(null)}
          // Opened from the Continue click itself: nothing awaits before the popup.
          onContinue={(clientRef) => {
            void openPopup({ ...popupInput(choosingClient), ...(clientRef ? { clientRef } : {}) });
            setChoosingClient(null);
          }}
        />
      )}
      {asked && target && choice && (
        <ConnectScopesModal
          packageId={packageId}
          authKey={asked.auth_key}
          manifest={target.manifest}
          choice={choice}
          tools={target.tool_catalog ?? []}
          clientOptions={clientChoiceFor(asked)}
        />
      )}
    </>
  );
  if (!target) return { flow: null, dialogs };
  const connect = (auth: IntegrationAuthStatus) => {
    if (!connectableAuthKeys(target.manifest, target.auths).has(auth.auth_key)) return;
    if (scopeChoiceFor(target.manifest.auths?.[auth.auth_key])) modal.open(auth.auth_key);
    else if (clientChoiceFor(auth)) setChoosingClient(auth);
    else void openPopup(popupInput(auth));
  };
  return {
    // Until the lists answer, a click could not ask which client: it waits.
    flow: {
      ...props,
      detail: target,
      connect,
      noDefault,
      isPending: isPending || clientLists.loading,
    },
    dialogs,
  };
}

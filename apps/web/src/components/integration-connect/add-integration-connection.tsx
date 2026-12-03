// SPDX-License-Identifier: Apache-2.0

import { useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Plus, Settings2 } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import {
  useSpaceClientLists,
  type IntegrationDetailWire,
  type IntegrationAuthStatus,
} from "../../hooks/use-integrations";
import { usePermissions } from "../../hooks/use-permissions";
import { clientChoiceOffered, clientChoiceOptions } from "../../lib/integration-client-choice";
import { OAuthClientChoiceModal } from "./oauth-client-choice-modal";
import { authMethodLabel } from "../../lib/integration-presentation";
import { TOOLBAR_ACTION } from "../../lib/toolbar-button";
import { connectableAuthKeys } from "./connectable-auth-keys";
import { isConnectionOwnedBy } from "./connection-ownership";
import { useHostedConnectPopup } from "./use-hosted-connect-popup";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { connectPopupInput, scopeChoiceFor } from "../integration-detail/connect-scope-choice";
import { ConnectScopesModal } from "../integration-detail/connect-scopes-dialog";
import { CONNECT_SCOPES_COMPANIONS, CONNECT_SCOPES_PARAM } from "../../lib/connect-request-params";

type AddProps = {
  packageId: string;
  detail: IntegrationDetailWire;
  userId?: string;
  onConfigure: (authKey?: string) => void;
  /** Setting up an auth method (`integrations:configure`). */
  canConfigure: boolean;
  /** Adding one's own connection (`integrations:connect`). */
  canConnect: boolean;
  /** Why adding one's own is refused here (an admin blocked personal connections). */
  blockedReason?: string;
};

/**
 * Single action for an integration; only genuinely multi-auth packages need a picker. An oauth2
 * method with a `scope_catalog` asks which permissions to request first, in a modal
 * (`?connectScopes=<method>`). Someone who manages the space's OAuth clients, with two or more to
 * pick from, is asked which client: in that modal when it opens, else in a dialog of its own; any
 * other connects at once.
 */
export function AddIntegrationConnection(props: AddProps) {
  const { packageId, detail, userId } = props;
  const modal = useUrlModalTarget(CONNECT_SCOPES_PARAM, detail.auths, (auth) => auth.auth_key, {
    companions: CONNECT_SCOPES_COMPANIONS,
  });
  const { openPopup, isPending } = useHostedConnectPopup();
  const mayChooseClient = usePermissions().can("integrations:configure");
  // Only someone who may choose reads the lists: a member connects through the default.
  const clientLists = useSpaceClientLists(
    packageId,
    mayChooseClient
      ? detail.auths
          .filter((auth) => auth.type === "oauth2" && !auth.client_auto_provisioned)
          .map((auth) => auth.auth_key)
      : [],
  );
  const [choosingClient, setChoosingClient] = useState<IntegrationAuthStatus | null>(null);
  /** The clients to ask about before connecting through `auth`; null for the one-click flow. */
  const clientChoiceFor = (auth: IntegrationAuthStatus) => {
    const list = clientLists.lists[auth.auth_key];
    if (!list) return null;
    const options = clientChoiceOptions(list, false);
    return clientChoiceOffered({
      mayChoose: mayChooseClient,
      oauth2: auth.type === "oauth2",
      autoProvisioned: auth.client_auto_provisioned,
      choices: options.choices,
    })
      ? options
      : null;
  };
  const forceAccountSelect = (auth: IntegrationAuthStatus) =>
    auth.connections.some((connection) => isConnectionOwnedBy(connection, userId));
  const popupInput = (auth: IntegrationAuthStatus) =>
    connectPopupInput(
      { packageId, authKey: auth.auth_key, choice: null },
      [],
      forceAccountSelect(auth),
    );
  const connect = (auth: IntegrationAuthStatus) => {
    if (!connectableAuthKeys(detail.manifest, detail.auths).has(auth.auth_key)) return;
    if (scopeChoiceFor(detail.manifest.auths?.[auth.auth_key])) modal.open(auth.auth_key);
    else if (clientChoiceFor(auth)) setChoosingClient(auth);
    else void openPopup(popupInput(auth));
  };
  const choosingOptions = choosingClient && clientChoiceFor(choosingClient);
  const asked = modal.target;
  const choice = asked && scopeChoiceFor(detail.manifest.auths?.[asked.auth_key]);
  return (
    <>
      {/* Until the lists answer, a click could not ask which client: it waits. */}
      <AddButton {...props} connect={connect} isPending={isPending || clientLists.loading} />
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
      {asked && choice && (
        <ConnectScopesModal
          packageId={packageId}
          authKey={asked.auth_key}
          manifest={detail.manifest}
          choice={choice}
          tools={detail.tool_catalog ?? []}
          forceAccountSelect={forceAccountSelect(asked)}
          clientOptions={clientChoiceFor(asked)}
        />
      )}
    </>
  );
}

/** The add action's button in every state: icon alone once its `bar` container is narrow. */
function AddConnectionButton({
  icon,
  label,
  chevron = false,
  ...props
}: Omit<ComponentProps<typeof Button>, "children"> & {
  icon: ReactNode;
  label: string;
  chevron?: boolean;
}) {
  return (
    <Button
      variant="outline"
      className={cn(TOOLBAR_ACTION, "@max-sm/bar:size-8 @max-sm/bar:p-0")}
      aria-label={label}
      title={label}
      {...props}
    >
      {icon}
      <span className="hidden @sm/bar:inline">{label}</span>
      {chevron && <ChevronDown className="hidden @sm/bar:inline" />}
    </Button>
  );
}

function AddButton({
  detail,
  onConfigure,
  canConfigure,
  canConnect,
  blockedReason,
  connect,
  isPending,
}: AddProps & { connect: (auth: IntegrationAuthStatus) => void; isPending: boolean }) {
  const { t } = useTranslation("settings");
  const allowed = connectableAuthKeys(detail.manifest, detail.auths);
  const label = t("integration.presentation.addConnection");
  // The button the server would refuse stays, dead, with the reason on it.
  const refused = (reason: string, testId: string) => (
    <DisabledReasonTooltip reason={reason}>
      <AddConnectionButton icon={<Plus />} label={label} disabled data-testid={testId} />
    </DisabledReasonTooltip>
  );
  if (!detail.auths.length) return null;
  // Only oauth2 methods without a usable client: registering one is an administrator's act.
  if (!allowed.size && !canConfigure)
    return refused(t("integration.auth.noClientHint"), "no-oauth-client");
  if (!allowed.size)
    return (
      <AddConnectionButton
        icon={<Settings2 />}
        label={t("integration.presentation.configureAuth")}
        onClick={() => onConfigure(detail.auths[0]?.auth_key)}
      />
    );
  if (blockedReason && canConnect) return refused(blockedReason, "connections-blocked-by-admin");
  // Each method offers what the caller may do with it: connect when it is
  // set up, set it up when it is not.
  const offered = detail.auths.filter((auth) =>
    allowed.has(auth.auth_key) ? canConnect : canConfigure,
  );
  if (!offered.length) return null;
  if (detail.auths.length === 1)
    return (
      <AddConnectionButton
        icon={<Plus />}
        label={label}
        onClick={() => connect(detail.auths[0]!)}
        disabled={isPending}
      />
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<AddConnectionButton icon={<Plus />} label={label} chevron disabled={isPending} />}
      />
      <DropdownMenuContent align="end">
        {offered.map((auth) => (
          <DropdownMenuItem
            key={auth.auth_key}
            onClick={() =>
              allowed.has(auth.auth_key) ? connect(auth) : onConfigure(auth.auth_key)
            }
          >
            <div>
              <p>{authMethodLabel(auth, detail.auths, t(`integration.auth.type.${auth.type}`))}</p>
              {!allowed.has(auth.auth_key) && (
                <p className="text-muted-foreground text-xs">
                  {t("integration.presentation.setupFirst")}
                </p>
              )}
            </div>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// SPDX-License-Identifier: Apache-2.0

import { useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Plus, Settings2 } from "lucide-react";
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
import { useInOwnPersonalSpace } from "../../hooks/use-current-space";
import { clientChoiceOffered, clientChoiceOptions } from "../../lib/integration-client-choice";
import { OAuthClientChoiceModal } from "./oauth-client-choice-modal";
import { authMethodLabel } from "../../lib/integration-presentation";
import { HeaderActionButton } from "../header-action-button";
import { connectableAuthKeys } from "./connectable-auth-keys";
import { useHostedConnectPopup } from "./use-hosted-connect-popup";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { connectPopupInput, scopeChoiceFor } from "../integration-detail/connect-scope-choice";
import { ConnectScopesModal } from "../integration-detail/connect-scopes-dialog";
import { CONNECT_SCOPES_COMPANIONS, CONNECT_SCOPES_PARAM } from "../../lib/connect-request-params";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../../lib/toolbar-button";

type AddProps = {
  packageId: string;
  detail: IntegrationDetailWire;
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
 * other connects through the space's default, and an auth whose default does not resolve is
 * refused with the reason.
 */
export function AddIntegrationConnection(props: AddProps) {
  const { packageId, detail } = props;
  const modal = useUrlModalTarget(CONNECT_SCOPES_PARAM, detail.auths, (auth) => auth.auth_key, {
    companions: CONNECT_SCOPES_COMPANIONS,
  });
  const { openPopup, isPending } = useHostedConnectPopup();
  const mayChooseClient = usePermissions().can("integrations:configure");
  // Someone who may choose picks from the list; anyone else connects through its `default`.
  const clientLists = useSpaceClientLists(
    packageId,
    detail.auths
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
      <AddButton
        {...props}
        connect={connect}
        noDefault={noDefault}
        isPending={isPending || clientLists.loading}
      />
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
          clientOptions={clientChoiceFor(asked)}
        />
      )}
    </>
  );
}

/**
 * The add action's button in every state: a header deed (`HeaderActionButton`), its icon alone
 * on a phone.
 */
function AddConnectionButton({
  icon,
  label,
  chevron = false,
  ...props
}: Omit<ComponentProps<typeof HeaderActionButton>, "children"> & {
  icon: ReactNode;
  label: string;
  chevron?: boolean;
}) {
  return (
    <HeaderActionButton className={TOOLBAR_PHONE_ICON} {...props}>
      {icon}
      <span className={TOOLBAR_PHONE_LABEL}>{label}</span>
      {chevron && <ChevronDown className="max-sm:hidden" />}
    </HeaderActionButton>
  );
}

function AddButton({
  detail,
  onConfigure,
  canConfigure,
  canConnect,
  blockedReason,
  connect,
  noDefault,
  isPending,
}: AddProps & {
  connect: (auth: IntegrationAuthStatus) => void;
  noDefault: (auth: IntegrationAuthStatus) => boolean;
  isPending: boolean;
}) {
  const { t } = useTranslation("settings");
  const allowed = connectableAuthKeys(detail.manifest, detail.auths);
  const label = t("integration.presentation.addConnection");
  const inPersonal = useInOwnPersonalSpace();
  // The button the server would refuse stays, dead, with the reason on it.
  const refused = (reason: string, testId: string) => (
    <DisabledReasonTooltip reason={reason}>
      <AddConnectionButton icon={<Plus />} label={label} disabled data-testid={testId} />
    </DisabledReasonTooltip>
  );
  if (!detail.auths.length) return null;
  // Only oauth2 methods without a usable client: registering one is an administrator's act.
  if (!allowed.size && !canConfigure)
    return refused(
      t(inPersonal ? "integration.auth.noClientHintPersonal" : "integration.auth.noClientHint"),
      "no-oauth-client",
    );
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
  const noDefaultReason = t("integration.connection.addNoDefaultClient");
  if (detail.auths.length === 1 && noDefault(detail.auths[0]!))
    return refused(noDefaultReason, "no-default-oauth-client");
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
            disabled={allowed.has(auth.auth_key) && noDefault(auth)}
            onClick={() =>
              allowed.has(auth.auth_key) ? connect(auth) : onConfigure(auth.auth_key)
            }
          >
            <div>
              <p>{authMethodLabel(auth, detail.auths, t(`integration.auth.type.${auth.type}`))}</p>
              {!allowed.has(auth.auth_key) ? (
                <p className="text-muted-foreground text-xs">
                  {t("integration.presentation.setupFirst")}
                </p>
              ) : (
                noDefault(auth) && (
                  <p className="text-muted-foreground text-xs">{noDefaultReason}</p>
                )
              )}
            </div>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

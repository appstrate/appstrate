// SPDX-License-Identifier: Apache-2.0

/**
 * Row controls as components: each owns state or a mutation, and `cell` runs during the table's
 * render (a hook there would be a hook in a loop).
 *
 * What the caller may do is the server's verdict (`allowed_actions`), not re-derived: the list
 * includes org-shared rows owned by OTHER members. Delete and reconnect stay on ownership alone
 * (no admin escape hatch by design). Writes also need `integrations:connect`; a row an admin pin
 * or the space default names refuses unshare/delete (409 `connection_pinned`): controls stay,
 * disabled, with the reason.
 */

import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Bot, Pencil, Plus, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { DropdownMenuLinkItem, DropdownMenuLabel } from "@appstrate/ui/components/dropdown-menu";
import { RenameModal } from "../rename-modal";
import { RowName } from "../row-name";
import {
  ConnectionRequestedScopesBadge,
  ConnectionStatusBadge,
} from "../integration-connect/connection-status-badge";
import { ConnectionShareEditor } from "../integration-connect/connection-share-editor";
import { ConnectionVariablesLine } from "../integration-connect/connection-variables-line";
import { reconnectWithScopesAction } from "../integration-connect/reconnect-with-scopes";
import { useHostedConnectPopup } from "../integration-connect/use-hosted-connect-popup";
import { ConnectionDeleteConfirm } from "../integration-connect/connection-delete-confirm";
import {
  connectionLockHintKey,
  reconnectBlockedKey,
} from "../integration-connect/connection-ownership";
import {
  useRenameIntegrationConnection,
  useConnectionShare,
  useSetConnectionAccess,
  useAgentsConsumingIntegration,
  useIntegrationPins,
  useIntegrationClients,
} from "../../hooks/use-integrations";
import { usePermissions, useRowSpaceGrants } from "../../hooks/use-permissions";
import {
  clientChoiceOffered,
  clientChoiceOptions,
  clientChoiceRef,
  clientListsLoading,
  initialClientChoice,
} from "../../lib/integration-client-choice";
import { OAuthClientChoiceModal } from "../integration-connect/oauth-client-choice-modal";
import type { ConnectionRow } from "../../lib/connection-rows";
import { scopeHeader } from "../../lib/scoping-headers";
import { connectionShareTargets } from "../../lib/connection-share-targets";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { useReachSpaceTargets } from "../../hooks/use-reach-space-targets";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useCanReach } from "../../hooks/use-can-reach";
import { packageRest } from "../../lib/addresses";
import { organizationConnectionRulesHref } from "../../lib/settings-section-href";
import { NO_ACCESS } from "../../lib/reach-axes";
import { TableRowActions } from "../table-row-actions";
import { CellEmpty } from "../table-cells";
import { RelativeTime } from "../relative-time";
import { ScopeSummaryText, type GrantSource } from "../integration-connect/scope-summary-text";
import { formatDateField } from "../../lib/format-date";
import { useStudioPath, useCurrentOrgId, useOrgSlug } from "../../hooks/use-scope";

/**
 * The agents an admin pin of the row's space binds this connection to; the queries only run for
 * a row a space's own admin pin locks (the organization's is changed in « Tous les espaces »).
 */
function usePinningAgents(connection: ConnectionRow, packageId: string) {
  const pinned =
    connection.locked_by === "admin_pin" && connection.locked_by_level !== "organization";
  const spaceId = connection.rowSpaceId;
  const { data: pins } = useIntegrationPins(pinned ? packageId : undefined, spaceId);
  const { data: agents } = useAgentsConsumingIntegration(pinned ? packageId : undefined, spaceId);
  if (!pinned || !pins) return [];
  return pins
    .filter((pin) => pin.connection_ids.includes(connection.id))
    .map((pin) => ({
      id: pin.agent_package_id,
      name:
        agents?.find((agent) => agent.agent_package_id === pin.agent_package_id)?.display_name ??
        pin.agent_package_id,
    }));
}

/** Why a locked row refuses unshare/delete: names the pinning agents when known, else the generic sentence. */
function useLockText(
  connection: ConnectionRow,
  packageId: string,
  isAdmin: boolean,
  lockKey: string | null,
) {
  const { t } = useTranslation("settings");
  const agents = usePinningAgents(connection, packageId);
  if (!lockKey) return { agents, text: null };
  if (agents.length === 0) return { agents, text: t(lockKey) };
  return {
    agents,
    text: [
      t("integration.connection.lock.pinnedTo", { agents: agents.map((a) => a.name).join(", ") }),
      t(
        isAdmin
          ? "integration.connection.lock.removeFromAgents"
          : "integration.connection.lock.askRemoveFromAgents",
        { count: agents.length },
      ),
    ].join(" "),
  };
}

/**
 * What the caller may do to this row in its space: the API's verdict on it (`allowed_actions`).
 * `orgLockHref`: the organization imposes the lock and the caller configures it there.
 */
function useRowGrants(connection: ConnectionRow, isAdmin: boolean) {
  const spaceId = connection.rowSpaceId;
  const actions = connection.allowed_actions ?? [];
  const { can } = usePermissions();
  const org = useOrgSlug();
  const byOrganization = connection.locked_by_level === "organization";
  const orgLockHref =
    byOrganization && org && can("org-integrations:configure")
      ? organizationConnectionRulesHref(org, connection.integration_package_id)
      : null;
  return {
    spaceId,
    canRename: actions.includes("rename"),
    canShare: actions.includes("share"),
    canUnshareHere: actions.includes("unshare_here"),
    lockKey: connectionLockHintKey(
      connection.locked_by,
      connection.locked_by_level,
      byOrganization ? orgLockHref !== null : isAdmin,
    ),
    orgLockHref,
  };
}

/**
 * The account: its label as plain text (renamed from the row menu, `ConnectionActionsCell`),
 * with the variables (instance URL) under it: they tell two accounts apart. The label cannot
 * be cleared: a run addresses each bound connection by it.
 */
export function AccountCell({
  connection,
  children,
}: {
  connection: ConnectionRow;
  /** Drawn under the name and its variables (the row's subtitle). */
  children?: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <RowName value={connection.label} testId={`connection-label-${connection.id}`} />
      <ConnectionVariablesLine
        variables={connection.variables}
        testId={`connection-variables-${connection.id}`}
      />
      {children}
    </div>
  );
}

/**
 * The row's second line: method · owner · granted scopes, on one truncating line, the whole text
 * (raw scopes included) on hover. Raised above the row's link so the hover reads.
 */
export function ConnectionSubtitle({
  connection,
  method,
  integration,
  authKey,
}: {
  connection: ConnectionRow;
  method: string;
  integration: GrantSource;
  authKey: string;
}) {
  const { t } = useTranslation("settings");
  const owner = connection.owner_name ?? t("integration.connection.ownerUnknown");
  const scopes = connection.scopes_granted;
  const full = [method, owner, ...(scopes.length > 0 ? [scopes.join(" ")] : [])].join(" · ");
  return (
    <p className="text-muted-foreground relative z-10 mt-0.5 truncate text-xs" title={full}>
      {method} · {owner}
      {scopes.length > 0 && (
        <>
          {" · "}
          <ScopeSummaryText integration={integration} authKey={authKey} scopes={scopes} />
        </>
      )}
    </p>
  );
}

/**
 * Connected, or needing a reconnection its owner alone can perform; under it, when the credential
 * expires, if it does.
 */
export function StatusCell({ connection }: { connection: ConnectionRow }) {
  const { t } = useTranslation("settings");
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ConnectionStatusBadge needsReconnection={connection.needs_reconnection} />
        <ConnectionRequestedScopesBadge scopes={connection.requested_scopes ?? []} />
      </div>
      {connection.expiresAt && (
        <p
          className="text-muted-foreground relative z-10 mt-0.5 truncate text-xs"
          title={formatDateField(connection.expiresAt, "datetime")}
        >
          {t("integration.connection.expiresOn", {
            date: formatDateField(connection.expiresAt, "date"),
          })}
        </p>
      )}
    </div>
  );
}

/**
 * When a call last used the connection, then when it was connected (or last reconnected). The
 * last use is absent when the reader may not read it: a dash, so the row keeps its height.
 */
export function ActivityCell({ connection }: { connection: ConnectionRow }) {
  const { t } = useTranslation("settings");
  const since = connection.reconnected_at ?? connection.createdAt;
  const reconnected = connection.reconnected_at !== null;
  return (
    <div className="min-w-0">
      <div className="truncate text-sm">
        {connection.lastUsedAt === undefined ? (
          <CellEmpty />
        ) : connection.lastUsedAt === null ? (
          <span className="text-muted-foreground relative z-10" title={t("connections.neverUsed")}>
            {t("integration.connection.neverUsedShort")}
          </span>
        ) : (
          <>
            {t("integration.connection.usedPrefix")}{" "}
            <RelativeTime value={connection.lastUsedAt} className="relative z-10" />
          </>
        )}
      </div>
      <p className="text-muted-foreground mt-0.5 truncate text-xs">
        {t(
          reconnected
            ? "integration.connection.reconnectedPrefix"
            : "integration.connection.connectedPrefix",
        )}{" "}
        <RelativeTime
          value={since}
          className="relative z-10"
          title={t(reconnected ? "connections.reconnectedOn" : "connections.connectedOn", {
            date: formatDateField(since, "datetime"),
          })}
        />
      </p>
    </div>
  );
}

/** Sharing is the owner's consent; a governor can only withdraw a colleague's share here. */
export function SharingCell({
  connection,
  packageId,
  isAdmin,
}: {
  connection: ConnectionRow;
  packageId: string;
  isAdmin: boolean;
}) {
  const { spaceId, canShare, canUnshareHere, lockKey } = useRowGrants(connection, isAdmin);
  const orgId = useCurrentOrgId();
  const shareConnection = useConnectionShare("share", packageId, spaceId);
  const setAccess = useSetConnectionAccess(packageId, spaceId);
  const unshareConnection = useConnectionShare("unshare", packageId, spaceId);
  const { text: lockText } = useLockText(connection, packageId, isAdmin, lockKey);
  const spanning = useSpansSpaces();
  const labelOf = useSpaceLabelOf();
  // Only the owner carries either list.
  const { targets: orgSpaces } = useReachSpaceTargets({ enabled: canShare });
  const shareableSpaceIds = useMemo(
    () => (connection.shareable_spaces ?? []).map((space) => space.id),
    [connection.shareable_spaces],
  );
  const shareTargets = useMemo(
    () =>
      connectionShareTargets(
        orgSpaces,
        connection.shareable_spaces ?? [],
        // A space shared into but absent from the library is named by the reader's own listing.
        (connection.shared_space_ids ?? []).map((id) => ({ id, name: labelOf(id) ?? id })),
      ),
    [orgSpaces, connection.shareable_spaces, connection.shared_space_ids, labelOf],
  );
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      <ConnectionShareEditor
        connectionId={connection.id}
        name={connection.label}
        scope={connection.scope}
        rowSpaceId={connection.spaceId}
        hereSpaceId={spaceId}
        targets={shareTargets}
        shareableSpaceIds={shareableSpaceIds}
        sharedSpaceIds={connection.shared_space_ids ?? []}
        sharedHere={connection.shared_here}
        canShare={canShare}
        canUnshareHere={canUnshareHere}
        lockHint={lockText}
        pending={shareConnection.isPending || unshareConnection.isPending || setAccess.isPending}
        onShare={(targetSpaceId) =>
          shareConnection.mutate({ connectionId: connection.id, spaceId: targetSpaceId })
        }
        canShareAllTeamSpaces={
          connection.allowed_actions?.includes("share_all_team_spaces") ?? false
        }
        access={connection.access ?? NO_ACCESS}
        onAccessChange={(body) => setAccess.mutateAsync({ connectionId: connection.id, body })}
        onUnshare={(targetSpaceId) =>
          unshareConnection.mutate({ connectionId: connection.id, spaceId: targetSpaceId })
        }
        spaceNameOf={spanning ? labelOf : undefined}
        audienceDoor={{ packageId, orgId, spaceId }}
      />
    </div>
  );
}

/**
 * Every deed of the row sits in its « … » menu: rename, reconnect, then delete. Reconnecting is
 * offered whatever the row's health, greyed with the reason when the server refuses it to the
 * owner; a dead row that cannot be renewed offers a replacement.
 */
export function ConnectionActionsCell({
  connection,
  packageId,
  authKey,
  methodReady,
  canCreate,
  canRenew,
  clientChoosable = false,
  isOwn,
  isAdmin,
}: {
  connection: ConnectionRow;
  packageId: string;
  authKey: string;
  methodReady: boolean;
  canCreate: boolean;
  canRenew: boolean;
  clientChoosable?: boolean;
  isOwn: boolean;
  isAdmin: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const renameConnection = useRenameIntegrationConnection();
  const [renameOpen, setRenameOpen] = useState(false);
  const { openPopup, isPending: reconnecting } = useHostedConnectPopup();
  const studio = useStudioPath();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [choosingClient, setChoosingClient] = useState(false);
  const { canRename, lockKey, spaceId, orgLockHref } = useRowGrants(connection, isAdmin);
  // Whoever configures the integration in the row's space, where the reconnect runs, may pick
  // the client among those the server lists for this reconnect.
  const grants = useRowSpaceGrants();
  const mayChooseClient = clientChoosable && canRenew && grants(spaceId, "integrations:configure");
  const clientList = useIntegrationClients(
    "space",
    mayChooseClient ? packageId : undefined,
    authKey,
    spaceId,
    connection.id,
  );
  const clientOptions = clientList.data ? clientChoiceOptions(clientList.data) : null;
  // Until the list answers, a click could not ask which client: the reconnect waits.
  const awaitingClients = clientListsLoading(!!mayChooseClient, [clientList]);
  // The server lists no client this connection may be renewed through.
  const noClientServes = !!clientOptions && clientOptions.choices.length === 0;
  const askClient =
    !!clientOptions &&
    clientChoiceOffered({
      mayChoose: mayChooseClient,
      oauth2: clientChoosable,
      autoProvisioned: false,
      choices: clientOptions.choices,
    });
  const orgId = useCurrentOrgId();
  // The kickoff runs in the row's space: its OAuth client is that space's.
  const space = orgId ? { orgId, spaceId } : undefined;
  const { text: lockHint, agents: pinningAgents } = useLockText(
    connection,
    packageId,
    isAdmin,
    lockKey,
  );
  const canReach = useCanReach();
  const blockedKey = reconnectBlockedKey(connection.reconnect_blocked_by);
  const needsRepair = isOwn && connection.needs_reconnection;
  return (
    <>
      <TableRowActions
        menuLabel={t("providers.moreActions", { name: connection.label })}
        isPending={reconnecting}
        actions={[
          {
            id: "rename",
            label: t("btn.rename", { ns: "common" }),
            icon: Pencil,
            onSelect: () => setRenameOpen(true),
            hidden: !canRename,
            testId: `connection-rename-${connection.id}`,
          },
          {
            id: "reconnect",
            label: t("btn.reconnect", { ns: "common" }),
            icon: RefreshCw,
            onSelect: () => {
              if (askClient) return setChoosingClient(true);
              // The one client left may not be the default: it is named.
              const clientRef =
                clientOptions &&
                clientChoiceRef(initialClientChoice(clientOptions), clientOptions.defaultRef);
              void openPopup({
                packageId,
                authKey,
                connectionId: connection.id,
                space,
                ...(clientRef ? { clientRef } : {}),
              });
            },
            disabled: awaitingClients || noClientServes,
            reason: noClientServes
              ? t("integration.connection.reconnectNoClient")
              : blockedKey
                ? t(blockedKey)
                : undefined,
            // Refused to its owner, it stays to say why; a colleague's row never offers it.
            hidden: !canRenew && !blockedKey,
            testId: `connection-reconnect-${connection.id}`,
          },
          reconnectWithScopesAction({
            label: t("integration.connection.reconnectWithScopes"),
            openPopup,
            enabled: canRenew && !noClientServes,
            packageId,
            authKey,
            connectionId: connection.id,
            scopes: connection.requested_scopes,
            space,
            testId: `connection-reconnect-scopes-${connection.id}`,
          }),
          {
            id: "replacement",
            label: t("integration.connection.replace"),
            icon: Plus,
            onSelect: () => void openPopup({ packageId, authKey, space }),
            hidden: !(needsRepair && canCreate && !canRenew),
            testId: `connection-replacement-${connection.id}`,
          },
          {
            id: "delete",
            label: t("integration.connection.delete"),
            icon: Trash2,
            onSelect: () => setConfirmDelete(true),
            disabled: !!lockHint,
            destructive: true,
            hidden: !isOwn,
            testId: `connection-delete-${connection.id}`,
          },
        ]}
      >
        {needsRepair && !canRenew && (
          <DropdownMenuLabel className="text-muted-foreground max-w-64 text-xs font-normal">
            {t(
              !methodReady
                ? "integrationWizard.connect.clientMissing"
                : canCreate
                  ? "detail.integrationMemberPicker.referencesStay"
                  : "detail.integrationMemberPicker.askForReplacement",
              { ns: "agents" },
            )}
          </DropdownMenuLabel>
        )}
        {/* In the menu: a disabled item takes no hover. */}
        {isOwn && lockHint && (
          <DropdownMenuLabel className="text-muted-foreground max-w-64 text-xs font-normal">
            {lockHint}
          </DropdownMenuLabel>
        )}
        {isOwn && lockHint && orgLockHref && (
          <DropdownMenuLinkItem
            render={<Link to={orgLockHref} />}
            data-testid={`connection-org-lock-${connection.id}`}
          >
            <Settings2 />
            {t("integration.connection.lock.openOrgRules")}
          </DropdownMenuLinkItem>
        )}
        {(isOwn ? pinningAgents : [])
          .filter((agent) => canReach(studio(packageRest("agent", agent.id))))
          .map((agent) => (
            <DropdownMenuLinkItem
              key={agent.id}
              render={<Link to={studio(packageRest("agent", agent.id))} />}
            >
              <Bot />
              {agent.name}
            </DropdownMenuLinkItem>
          ))}
      </TableRowActions>
      <ConnectionDeleteConfirm
        connectionId={connection.id}
        name={connection.label}
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
      />
      {choosingClient && clientOptions && (
        <OAuthClientChoiceModal
          options={clientOptions}
          onClose={() => setChoosingClient(false)}
          // Opened from the Continue click itself: nothing awaits before the popup.
          onContinue={(clientRef) => {
            void openPopup({
              packageId,
              authKey,
              connectionId: connection.id,
              space,
              ...(clientRef ? { clientRef } : {}),
            });
            setChoosingClient(false);
          }}
        />
      )}
      <RenameModal
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        title={t("rename.connection")}
        value={connection.label}
        placeholder={t("integration.connection.labelPlaceholder")}
        onSave={async (next) => {
          await renameConnection.mutateAsync({
            params: {
              path: { packageId, connectionId: connection.id },
              header: scopeHeader({ spaceId }),
            },
            body: { label: next },
          });
        }}
      />
    </>
  );
}

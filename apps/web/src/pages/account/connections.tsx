// SPDX-License-Identifier: Apache-2.0

import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Card } from "@appstrate/ui/components/card";
import { Fragment, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Boxes, Unplug, Pencil, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { DropdownMenuLabel, DropdownMenuLinkItem } from "@appstrate/ui/components/dropdown-menu";
import { cn } from "@appstrate/ui/cn";
import { SkeletonLine } from "../../components/skeleton-line";
import { SourceGroupCardSkeleton } from "../../components/loading-skeletons";
import { useMyConnections, useRenameMeConnection } from "../../hooks/use-me-connections";
import { useSetConnectionAccess, useConnectionShare } from "../../hooks/use-integrations";
import { connectionDateRows } from "../../components/integration-connect/connection-date-rows";
import { connectionShareTargets } from "../../lib/connection-share-targets";
import type { MenuAction } from "../../lib/menu-action";
import type { ReachAccess } from "../../lib/reach-axes";
import { EmptyState, EmptyStateAction } from "../../components/page-states";
import { ItemList } from "../../components/item-list";
import { PackageIcon } from "../../components/package-icon";
import { RenameModal } from "../../components/rename-modal";
import { PendingButton } from "../../components/app-ui/pending-button";
import { RowName } from "../../components/row-name";
import { TableRowActions } from "../../components/table-row-actions";
import {
  ConnectionRequestedScopesBadge,
  ConnectionStatusBadge,
} from "../../components/integration-connect/connection-status-badge";
import { ConnectionDeleteConfirm } from "../../components/integration-connect/connection-delete-confirm";
import { reconnectWithScopesAction } from "../../components/integration-connect/reconnect-with-scopes";
import type { MeConnectionEntry, MeConnectionSourceGroup } from "@appstrate/shared-types";
import { useLastOrgStudioPath } from "../../hooks/use-can-reach";
import { useConsumedSearchParam } from "../../hooks/use-consumed-search-param";
import { useOrg } from "../../hooks/use-org";
import { organizationConnectionRulesHref } from "../../lib/settings-section-href";
import { connectionLockHintKey } from "../../components/integration-connect/connection-ownership";
import { useSpacesByOrg, type SpaceListing } from "../../hooks/use-spaces";
import { connectionRowConfigures, connectsInSpace } from "../../lib/space-lists";
import { isSpaceId, packageRest, studioPath } from "../../lib/addresses";
import { connectionsByOrg } from "../../lib/connection-rows";
import { CONNECTION_PARAM } from "../../lib/notification-row";
import { useHostedConnectPopup } from "../../components/integration-connect/use-hosted-connect-popup";
import { ConnectionScopeBadge } from "../../components/integration-connect/connection-scope-badge";
import { ConnectionShareEditor } from "../../components/integration-connect/connection-share-editor";

// ─────────────────────────────────────────────
// Connection row (integration connection)
// ─────────────────────────────────────────────

/**
 * What a connection to renew asks of its owner, in view: the action itself, or that it cannot be
 * renewed from here (the server gives no reason), and the way to where its account is connected again.
 */
function ConnectionRepair({
  action,
  pending,
  connectAgain,
}: {
  /** `null`: the connection cannot be renewed from here. */
  action: MenuAction | null;
  pending: boolean;
  /** `null`: no page the reader opens connects it. */
  connectAgain: { href: string; space: string } | null;
}) {
  const { t } = useTranslation("settings");
  if (action) {
    const Icon = action.icon;
    return (
      <PendingButton
        variant="outline"
        size="sm"
        className="self-start"
        pending={pending}
        onClick={action.onSelect}
        data-testid={action.testId}
      >
        <Icon />
        {action.label}
      </PendingButton>
    );
  }
  return (
    <p className="text-sm">
      {t("connections.notRenewable")}
      {connectAgain && (
        <>
          {" "}
          <Link to={connectAgain.href} className="text-primary hover:underline">
            {t("connections.connectAgain", { space: connectAgain.space })}
          </Link>
        </>
      )}
    </p>
  );
}

/** Brings the row a link asked for into view and gives it the focus. */
const revealRow = (row: HTMLElement | null) => {
  row?.scrollIntoView({ block: "center" });
  row?.focus({ preventScroll: true });
};

function ConnectionRow({
  conn,
  targeted,
  onTargetLeft,
  spaces,
  packageId,
  onRename,
  onShare,
  onAccessChange,
  onUnshare,
  sharing,
}: {
  conn: MeConnectionEntry;
  /** The row the address asked for: focused and marked until the focus leaves it. */
  targeted: boolean;
  onTargetLeft: () => void;
  /** The space listing of the row's own organization: its pins and shares are judged there. */
  spaces: SpaceListing | undefined;
  packageId: string;
  onRename: (label: string) => Promise<unknown>;
  onShare: (spaceId: string) => void;
  onAccessChange: (next: ReachAccess) => Promise<unknown>;
  onUnshare: (spaceId: string) => void;
  sharing: boolean;
}) {
  const { t } = useTranslation(["settings", "common", "agents"]);
  const [renameOpen, setRenameOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { orgs } = useOrg();
  const org = orgs.find((o) => o.id === conn.org.id);
  // A lock the organization imposes is changed in its « Tous les espaces », by whoever configures it there.
  const byOrganization = conn.locked_by_level === "organization";
  const orgLockPath =
    byOrganization && org?.permissions.includes("org-integrations:configure")
      ? organizationConnectionRulesHref(org.slug, packageId)
      : null;
  const configures = byOrganization ? orgLockPath !== null : connectionRowConfigures(conn, spaces);
  const lockKey = connectionLockHintKey(conn.locked_by, conn.locked_by_level, configures);
  const lockHint = lockKey ? t(lockKey) : null;
  const canRename = conn.allowed_actions.includes("rename");
  const { openPopup, isPending: reconnecting } = useHostedConnectPopup();
  const reconnectSpaceId = conn.reconnect_space_id;
  const reconnect: MenuAction = {
    id: "reconnect",
    label: t("btn.reconnect", { ns: "common" }),
    icon: RefreshCw,
    onSelect: () =>
      reconnectSpaceId &&
      void openPopup({
        packageId,
        authKey: conn.auth_key,
        connectionId: conn.connection_id,
        space: { orgId: conn.org.id, spaceId: reconnectSpaceId },
      }),
    hidden: reconnectSpaceId === null,
    testId: `connection-reconnect-${conn.connection_id}`,
  };
  const reconnectWithScopes = reconnectWithScopesAction({
    label: t("integration.connection.reconnectWithScopes"),
    openPopup,
    enabled: reconnectSpaceId !== null,
    packageId,
    authKey: conn.auth_key,
    connectionId: conn.connection_id,
    scopes: conn.requested_scopes,
    space: reconnectSpaceId ? { orgId: conn.org.id, spaceId: reconnectSpaceId } : undefined,
    testId: `connection-reconnect-scopes-${conn.connection_id}`,
  });
  // What the row's state asks for stands on the row, not in its menu.
  const asksScopes = conn.requested_scopes.length > 0;
  const repair = asksScopes ? reconnectWithScopes : conn.needs_reconnection ? reconnect : null;
  // Its account is connected again where it was connected.
  const home = conn.space ?? conn.origin_space;
  const connectAgain =
    org && home && isSpaceId(home.id) && connectsInSpace(spaces, home.id)
      ? {
          href: `${studioPath({ org: org.slug, space: home.id }, packageRest("integration", packageId))}#connections`,
          space: home.name,
        }
      : null;
  const canShare = conn.allowed_actions.includes("share");
  const canShareAllTeamSpaces = conn.allowed_actions.includes("share_all_team_spaces");
  const shareTargets = connectionShareTargets(spaces, conn.shareable_spaces, conn.shared_spaces);

  const rows: { label: string; value: React.ReactNode }[] = [];

  // Identity (account email / profile name)
  if (conn.identity) {
    rows.push({
      label: t("account.sectionAccount"),
      value: conn.identity,
    });
  }

  // Org, and the one space a space-scoped row lives in
  rows.push({
    label: t("source.org"),
    value: (
      <>
        <span>{conn.org.name}</span>
        {conn.space && <span className="text-muted-foreground"> &middot; {conn.space.name}</span>}
      </>
    ),
  });

  if (conn.origin_space) {
    rows.push({ label: t("connections.originLabel"), value: conn.origin_space.name });
  }

  rows.push({
    label: t("connections.sharedSpacesLabel"),
    value:
      conn.shared_spaces.length > 0
        ? conn.shared_spaces.map((s) => s.name).join(", ")
        : t("viewAs.noSpace"),
  });

  // Reuse hint — the agents of its spaces that declare the integration, killing the
  // "do I need one connection per agent?" confusion.
  if (typeof conn.reused_by_agents === "number") {
    rows.push({
      label: t("connections.reusedByLabel"),
      value:
        conn.reused_by_agents === 0
          ? t("connections.reusedByNone")
          : t("connections.reusedByCount", { count: conn.reused_by_agents }),
    });
  }

  rows.push(...connectionDateRows(conn, t));

  // Scopes
  if (conn.scopes_granted.length > 0) {
    rows.push({
      label: t("roles.permissionsLabel"),
      value: conn.scopes_granted.join(", "),
    });
  }

  return (
    <div
      data-row
      role="group"
      aria-label={conn.label}
      tabIndex={-1}
      ref={targeted ? revealRow : undefined}
      onBlur={
        targeted
          ? (event) => {
              // The window losing the focus (the reconnect popup) leaves the element its own.
              if (event.target === document.activeElement) return;
              if (!event.currentTarget.contains(event.relatedTarget)) onTargetLeft();
            }
          : undefined
      }
      className={cn(
        "border-border flex items-start justify-between gap-4 rounded-md border p-3 outline-none",
        targeted && "ring-ring ring-2",
      )}
    >
      <div className="flex flex-1 flex-col gap-2">
        {/* Header: label (editable for integration) + status */}
        <div className="flex flex-wrap items-center gap-2">
          <RowName value={conn.label} />
          <ConnectionStatusBadge needsReconnection={conn.needs_reconnection} />
          <ConnectionScopeBadge scope={conn.scope} />
          <ConnectionRequestedScopesBadge scopes={conn.requested_scopes} />
        </div>

        {repair && (
          <ConnectionRepair
            action={repair.hidden ? null : repair}
            pending={reconnecting}
            connectAgain={connectAgain}
          />
        )}

        {/* Detail rows */}
        <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {rows.map((r, i) => (
            <Fragment key={`${r.label}-${i}`}>
              <span className="text-muted-foreground text-xs font-medium">{r.label}</span>
              <span className="text-foreground text-xs">{r.value}</span>
            </Fragment>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ConnectionShareEditor
            connectionId={conn.connection_id}
            name={conn.label}
            scope={conn.scope}
            rowSpaceId={conn.space?.id ?? null}
            hereSpaceId={null}
            targets={shareTargets}
            shareableSpaceIds={conn.shareable_spaces.map((s) => s.id)}
            sharedSpaceIds={conn.shared_spaces.map((s) => s.id)}
            sharedHere={false}
            canShare={canShare}
            canUnshareHere={false}
            lockHint={null}
            pending={sharing}
            onShare={onShare}
            canShareAllTeamSpaces={canShareAllTeamSpaces}
            access={conn.access}
            onAccessChange={onAccessChange}
            onUnshare={onUnshare}
            audienceDoor={{ orgId: conn.org.id, spaceId: null }}
          />
          {lockHint && <span className="text-muted-foreground text-[0.65rem]">{lockHint}</span>}
        </div>
      </div>

      <TableRowActions
        menuLabel={t("providers.moreActions", { name: conn.label })}
        isPending={reconnecting}
        actions={[
          {
            id: "rename",
            label: t("btn.rename", { ns: "common" }),
            icon: Pencil,
            onSelect: () => setRenameOpen(true),
            hidden: !canRename,
          },
          ...(repair === reconnect ? [] : [reconnect]),
          {
            id: "delete",
            label: t("integration.connection.delete"),
            icon: Trash2,
            onSelect: () => setConfirmDelete(true),
            disabled: !!lockHint,
            destructive: true,
          },
        ]}
      >
        {/* Said in the menu, where the dead item is: a disabled item takes no hover. */}
        {lockHint && (
          <DropdownMenuLabel className="text-muted-foreground max-w-64 text-xs font-normal">
            {lockHint}
          </DropdownMenuLabel>
        )}
        {lockHint && orgLockPath && (
          <DropdownMenuLinkItem
            render={<Link to={orgLockPath} />}
            data-testid={`connection-org-lock-${conn.connection_id}`}
          >
            <Settings2 />
            {t("integration.connection.lock.openOrgRules")}
          </DropdownMenuLinkItem>
        )}
      </TableRowActions>
      <RenameModal
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        title={t("rename.connection")}
        value={conn.label}
        placeholder={t("connections.labelPlaceholder")}
        onSave={async (label) => {
          await onRename(label);
        }}
      />
      <ConnectionDeleteConfirm
        connectionId={conn.connection_id}
        name={conn.label}
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  );
}

// ─────────────────────────────────────────────
// Source group card (one per integration)
// ─────────────────────────────────────────────

function SourceGroupCard({
  group,
  expanded,
  onToggle,
  renderRow,
}: {
  group: MeConnectionSourceGroup;
  expanded: boolean;
  onToggle: () => void;
  renderRow: (conn: MeConnectionEntry) => React.ReactNode;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const byOrg = connectionsByOrg(group.connections);
  return (
    <Card className="p-5">
      <div className="flex cursor-pointer items-center justify-between" onClick={onToggle}>
        <div className="flex items-center gap-3">
          <PackageIcon type="integration" icon={group.logo} size="sm" />
          <div className="flex-1">
            <div className="flex items-center gap-2">
              <h3 className="text-[0.95rem] font-semibold">{group.display_name}</h3>
              <span className="text-muted-foreground border-border rounded-full border bg-transparent px-2 py-px text-[0.65rem] tracking-wide uppercase">
                {t("connections.kindIntegration")}
              </span>
            </div>
            <span className="text-muted-foreground text-sm">
              {t("connections.connectionCount", { count: group.total_connections })}
            </span>
          </div>
        </div>
        <span
          className={cn(
            "text-muted-foreground duration-fast ease-surface text-xs transition-transform",
            expanded && "rotate-90",
          )}
        >
          &#9654;
        </span>
      </div>

      {expanded && (
        <div className="border-border mt-3 flex flex-col gap-2 border-t pt-3">
          {byOrg.map(({ org, connections }) => (
            <Fragment key={org.id}>
              {/* Rows of several organizations look alike: each set is headed by its own. */}
              {byOrg.length > 1 && (
                <h4 className="text-muted-foreground mt-1 text-xs font-medium">{org.name}</h4>
              )}
              {connections.map((conn) => (
                <div key={conn.connection_id}>{renderRow(conn)}</div>
              ))}
            </Fragment>
          ))}
        </div>
      )}
    </Card>
  );
}

// ─────────────────────────────────────────────
// Page
// ─────────────────────────────────────────────

const groupKey = (group: MeConnectionSourceGroup) => `${group.kind}:${group.source_id}`;

export function AccountConnectionsPage() {
  const { t } = useTranslation(["settings", "common"]);
  const { data: groups, isLoading, isFetching, error } = useMyConnections();
  // The address names no organization: the Studio is reached in the one the home opens.
  const integrationsPath = useLastOrgStudioPath("integrations");
  // Each row is judged in its own organization: one space listing per organization listed.
  const orgIds = useMemo(
    () => [...new Set((groups ?? []).flatMap((g) => g.connections.map((c) => c.org.id)))],
    [groups],
  );
  const spacesByOrg = useSpacesByOrg(orgIds);

  const renameIntegration = useRenameMeConnection();
  const shareIntegration = useConnectionShare("share");
  const setAccess = useSetConnectionAccess();
  const unshareIntegration = useConnectionShare("unshare");

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const totalConnections = useMemo(
    () => (groups ?? []).reduce((s, g) => s + g.total_connections, 0),
    [groups],
  );

  // The connection the address asks for: its group opens once the list has it, or the page says the
  // list has none, one time only. A list still being read may miss a new one.
  const asked = useConsumedSearchParam(CONNECTION_PARAM);
  const [targetId, setTargetId] = useState(asked);
  const [outcome, setOutcome] = useState<"revealed" | "gone" | null>(null);
  const askedGroup = groups?.find((group) =>
    group.connections.some((conn) => conn.connection_id === asked),
  );
  if (askedGroup && outcome === null) {
    setOutcome("revealed");
    setExpanded((prev) => new Set(prev).add(groupKey(askedGroup)));
  } else if (asked && groups && !isFetching && !error && outcome === null) {
    setOutcome("gone");
  }

  const toggle = (key: string) => {
    setTargetId(null);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <>
      <div className="mb-4 flex items-center justify-between">
        <div className="text-muted-foreground text-sm font-medium">
          {t("connections.myConnections")}
        </div>
        {isLoading ? (
          <SkeletonLine className="w-20 text-xs" />
        ) : (
          <span className="text-muted-foreground text-xs">
            {t("connections.totalConnections", { count: totalConnections })}
          </span>
        )}
      </div>

      <Card className="mb-4 p-5">
        <p className="text-muted-foreground text-sm">
          {t("connections.descriptionUnified")}
          {integrationsPath && (
            <>
              {" "}
              <Link
                to={integrationsPath}
                className="text-primary text-sm no-underline hover:underline"
              >
                {t("connections.connectMore")}
              </Link>
            </>
          )}
        </p>
      </Card>

      {outcome === "gone" && (
        <Alert className="mb-4">
          <AlertDescription>{t("connections.gone")}</AlertDescription>
        </Alert>
      )}

      <ItemList
        items={groups ?? []}
        itemKey={groupKey}
        isLoading={isLoading}
        placeholder={<SourceGroupCardSkeleton />}
        failure={error}
        empty={
          <EmptyState
            message={t("connections.noConnections")}
            hint={t("connections.noConnectionsHint")}
            icon={Unplug}
          >
            {integrationsPath && (
              <EmptyStateAction
                action={{
                  label: t("connections.goToConnections"),
                  icon: Boxes,
                  to: integrationsPath,
                }}
              />
            )}
          </EmptyState>
        }
        renderItem={(group) => {
          const key = groupKey(group);
          return (
            <SourceGroupCard
              group={group}
              expanded={expanded.has(key)}
              onToggle={() => toggle(key)}
              renderRow={(conn) => (
                <ConnectionRow
                  conn={conn}
                  targeted={conn.connection_id === targetId}
                  onTargetLeft={() => setTargetId(null)}
                  spaces={spacesByOrg.get(conn.org.id)}
                  packageId={group.source_id}
                  sharing={
                    shareIntegration.isPending ||
                    unshareIntegration.isPending ||
                    setAccess.isPending
                  }
                  onRename={(label) =>
                    renameIntegration.mutateAsync({
                      connectionId: conn.connection_id,
                      body: { label },
                    })
                  }
                  onShare={(spaceId) =>
                    shareIntegration.mutate({ connectionId: conn.connection_id, spaceId })
                  }
                  onAccessChange={(body) =>
                    setAccess.mutateAsync({ connectionId: conn.connection_id, body })
                  }
                  onUnshare={(spaceId) =>
                    unshareIntegration.mutate({ connectionId: conn.connection_id, spaceId })
                  }
                />
              )}
            />
          );
        }}
      />
    </>
  );
}

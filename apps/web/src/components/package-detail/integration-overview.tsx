// SPDX-License-Identifier: Apache-2.0

import { useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { Layers, Plug, Wrench } from "lucide-react";
import { HealthCard, HealthCardItem, HealthAction, HealthIssueBadge } from "../health-card";
import {
  useSpaceClientLists,
  type IntegrationDetailWire,
  type IntegrationAuthStatus,
} from "../../hooks/use-integrations";
import { useAgentsAmong } from "../../hooks/use-packages";
import { useSpansSpaces, useWorkingSpaceWording } from "../../hooks/use-spans-spaces";
import { useSpaceLink } from "../../hooks/use-current-space";
import { useMyConnections } from "../../hooks/use-me-connections";
import { connectionsInSpaces } from "../../lib/connection-count";
import { authMethodLabel } from "../../lib/integration-presentation";
import { packageRest } from "../../lib/addresses";
import { isOauthAuthConnectable } from "../integration-connect/connectable-auth-keys";
import { DetailSectionCard } from "../detail-section-card";
import { SkeletonLine } from "../skeleton-line";
import { OperationalStat } from "../operational-stat";
import { isUsableToolStatus } from "../../lib/integration-tool-policy";
import { AvailabilityCard, AvailabilityCardSkeleton } from "./availability-card";
import { useSheetPath, useStudioPath, useCurrentOrgId } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";

export function IntegrationOverview({
  packageId,
  detail,
  spaceIds,
  dependentIds,
  onOpenConnections,
  onConfigureAuth,
}: {
  packageId: string;
  detail: IntegrationDetailWire;
  /** The spaces the integration is active in; `undefined` while they load. */
  spaceIds?: readonly string[];
  /** The organization's agents depending on this integration, in every space. */
  dependentIds?: ReadonlyArray<string>;
  onOpenConnections: (authKey?: string) => void;
  /** Omitted for members who cannot configure authentication. */
  onConfigureAuth?: (authKey: string) => void;
}) {
  const { t } = useTranslation("settings");
  const location = useLocation();
  const spanning = useSpansSpaces();
  const linkInSpace = useSpaceLink();
  const studio = useStudioPath();
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  // The agents of the working space, or in « Tous les espaces » of every space reached, each
  // opening in its own: those of another space would answer 404 here.
  const { data: agents, isLoading: agentsLoading } = useAgentsAmong(dependentIds, spanning);
  const previewAgent = agents?.[0];
  // In « Tous les espaces » the figures are the reader's own connections across the
  // integration's spaces, as its index card counts them; otherwise the working space's.
  const { data: myConnections } = useMyConnections(spanning);
  const orgId = useCurrentOrgId();
  const spaceWording = useWorkingSpaceWording();
  const across =
    spanning && myConnections && spaceIds
      ? connectionsInSpaces(
          myConnections.find((group) => group.source_id === packageId)?.connections ?? [],
          orgId,
          spaceIds,
        )
      : undefined;
  const hereConnections = [
    ...new Map(
      detail.auths
        .flatMap((auth) => auth.connections)
        .map((connection) => [connection.id, connection]),
    ).values(),
  ];
  const connections = spanning ? across : hereConnections;
  const connectionCount = connections?.length;
  const reconnect = connections?.filter((connection) => connection.needs_reconnection).length;
  const reconnectOf = (auth: IntegrationAuthStatus) =>
    (spanning
      ? across?.filter((connection) => connection.auth_key === auth.auth_key)
      : auth.connections
    )?.filter((connection) => connection.needs_reconnection).length ?? 0;
  const figure = (value: number | undefined) =>
    value === undefined ? <SkeletonLine className="w-10" /> : value;
  const catalog = detail.tool_catalog ?? [];
  const available = catalog.filter((tool) => isUsableToolStatus(tool.status)).length;
  const pending = catalog.filter((tool) => tool.status === "pending").length;
  const connectionsTo = { pathname: location.pathname, hash: "#connections" };
  // The tools and their review are the organization's, on the sheet's « Outils ». No target for a
  // reader the sheet does not open for.
  const toolsTarget = opens(packageId) ? { to: sheet(packageId, { tab: "tools" }) } : undefined;
  const labelFor = (auth: IntegrationAuthStatus) =>
    authMethodLabel(auth, detail.auths, t(`integration.auth.type.${auth.type}`));
  const prepared = (auth: IntegrationAuthStatus) =>
    auth.type !== "oauth2" || isOauthAuthConnectable(auth);
  // The lists the connect action reads for the same methods, from one cache.
  const clientLists = useSpaceClientLists(
    packageId,
    detail.active
      ? detail.auths
          .filter((auth) => auth.type === "oauth2" && !auth.client_auto_provisioned)
          .map((auth) => auth.auth_key)
      : [],
  );
  // An OAuth client is set per space: across spaces the item names the space it was read in.
  const issues =
    detail.active || spanning
      ? detail.auths.flatMap((auth) => {
          const items: { key: string; title: string; onClick?: () => void; action: string }[] = [];
          if (detail.active && !prepared(auth))
            items.push({
              key: `setup:${auth.auth_key}`,
              title: spaceWording("integration.health.setup", "integration.health.setupIn", {
                method: labelFor(auth),
              }),
              onClick: onConfigureAuth ? () => onConfigureAuth(auth.auth_key) : undefined,
              action: t("detail.diagnostics.fix", { ns: "agents" }),
            });
          if (clientLists.lists[auth.auth_key]?.clients.some((client) => client.server_changed))
            items.push({
              key: `server:${auth.auth_key}`,
              title: spaceWording(
                "integration.health.serverChanged",
                "integration.health.serverChangedIn",
                { method: labelFor(auth) },
              ),
              onClick: onConfigureAuth ? () => onConfigureAuth(auth.auth_key) : undefined,
              action: t("detail.diagnostics.fix", { ns: "agents" }),
            });
          const count = reconnectOf(auth);
          if (count)
            items.push({
              key: `reconnect:${auth.auth_key}`,
              title: t("integration.health.reconnect", { method: labelFor(auth), count }),
              onClick: () => onOpenConnections(auth.auth_key),
              action: t("detail.diagnostics.fix", { ns: "agents" }),
            });
          return items;
        })
      : [];

  return (
    <div className="flex flex-col gap-6" data-testid="integration-overview">
      {/* The working space's: « Tous les espaces » has none to say. */}
      {!spanning && (
        <AvailabilityCard
          type="integration"
          packageId={packageId}
          availability={detail.availability}
        />
      )}
      {issues.length > 0 && (
        <HealthCard
          title={t("integration.health.title")}
          tone="warning"
          badge={
            <HealthIssueBadge>
              {t("integration.health.count", { count: issues.length })}
            </HealthIssueBadge>
          }
        >
          <ul className="divide-y px-4">
            {issues.map((issue) => (
              <HealthCardItem
                key={issue.key}
                title={issue.title}
                description={!issue.onClick ? t("integration.health.adminRequired") : undefined}
                actions={
                  issue.onClick && (
                    <HealthAction onClick={issue.onClick}>{issue.action}</HealthAction>
                  )
                }
              />
            ))}
          </ul>
        </HealthCard>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-3">
        <DetailSectionCard
          title={t("integration.tabs.connections")}
          icon={Plug}
          bodyClassName="p-0"
        >
          {/* An integration declaring no auths (AFPS §7.2) binds no connection: nothing to count. */}
          {detail.auths.length === 0 ? (
            <p className="text-muted-foreground px-4 py-4 text-sm">{t("integration.auth.none")}</p>
          ) : (
            <dl className="divide-y">
              <OperationalStat
                label={t("integration.summary.connections")}
                value={figure(connectionCount)}
                target={connectionCount ? { to: connectionsTo } : undefined}
              />
              <OperationalStat
                label={t("integration.summary.reauthorize")}
                value={figure(reconnect)}
                target={reconnect ? { to: connectionsTo } : undefined}
              />
            </dl>
          )}
        </DetailSectionCard>
        <DetailSectionCard
          title={t("integration.summary.agents")}
          icon={Layers}
          bodyClassName="p-0"
        >
          <dl className="divide-y">
            <OperationalStat
              label={t("integration.summary.agentsCount")}
              value={agentsLoading ? <SkeletonLine className="w-10" /> : (agents?.length ?? "—")}
            />
            <OperationalStat
              label={t("integration.summary.agentPreview")}
              value={
                agentsLoading ? (
                  <SkeletonLine className="w-28 text-sm font-medium" />
                ) : (
                  <span
                    className="block truncate text-sm font-medium"
                    title={previewAgent?.display_name || previewAgent?.id}
                  >
                    {previewAgent ? previewAgent.display_name || previewAgent.id : "—"}
                  </span>
                )
              }
              target={
                previewAgent
                  ? {
                      to: linkInSpace(
                        studio(packageRest("agent", previewAgent.id)),
                        previewAgent.space_ids,
                      ),
                    }
                  : undefined
              }
            />
          </dl>
        </DetailSectionCard>
        <DetailSectionCard title={t("integration.tabs.tools")} icon={Wrench} bodyClassName="p-0">
          <dl className="divide-y">
            <OperationalStat
              label={t("integration.summary.availableTools")}
              value={available}
              target={catalog.length > 0 ? toolsTarget : undefined}
            />
            {pending > 0 && (
              <OperationalStat
                label={t("integrationTools.review.title", { ns: "agents" })}
                value={pending}
                target={toolsTarget}
              />
            )}
          </dl>
        </DetailSectionCard>
      </div>
    </div>
  );
}

/**
 * The integration's overview while it loads: the availability card (in one space) and the three summary cards drawn by the same components, labels included. The health
 * card above them only exists when something needs fixing, so it is not drawn.
 */
export function IntegrationOverviewSkeleton() {
  const { t } = useTranslation("settings");
  const spanning = useSpansSpaces();
  const value = <SkeletonLine className="w-10" />;
  return (
    <>
      <div className="flex flex-col gap-6">
        {/* Drawn out of « Tous les espaces », where the card exists. */}
        {!spanning && <AvailabilityCardSkeleton />}
        <div className="grid items-start gap-4 lg:grid-cols-3">
          <DetailSectionCard
            title={t("integration.tabs.connections")}
            icon={Plug}
            bodyClassName="p-0"
          >
            <dl className="divide-y">
              <OperationalStat label={t("integration.summary.connections")} value={value} />
              <OperationalStat label={t("integration.summary.reauthorize")} value={value} />
            </dl>
          </DetailSectionCard>
          <DetailSectionCard
            title={t("integration.summary.agents")}
            icon={Layers}
            bodyClassName="p-0"
          >
            <dl className="divide-y">
              <OperationalStat label={t("integration.summary.agentsCount")} value={value} />
              <OperationalStat
                label={t("integration.summary.agentPreview")}
                value={<SkeletonLine className="w-28 text-sm font-medium" />}
              />
            </dl>
          </DetailSectionCard>
          <DetailSectionCard title={t("integration.tabs.tools")} icon={Wrench} bodyClassName="p-0">
            <dl className="divide-y">
              <OperationalStat label={t("integration.summary.availableTools")} value={value} />
            </dl>
          </DetailSectionCard>
        </div>
      </div>
    </>
  );
}

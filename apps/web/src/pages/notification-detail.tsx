// SPDX-License-Identifier: Apache-2.0

/**
 * A notification's own page (`/o/:org/s/:space/notifications/:id`), where the bell leads every
 * kind but a failed run: opening it marks the notification read.
 */

import { useEffect } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Bell } from "lucide-react";
import { DetailBar } from "../components/detail-bar";
import { DetailSectionCard } from "../components/detail-section-card";
import { HeaderActionButton } from "../components/header-action-button";
import { NotificationDetailSkeleton } from "../components/loading-skeletons";
import { UnreadableDetail } from "../components/unreadable-detail";
import { ResourceReadSpace } from "../components/resource-read-space";
import { SpaceNameOf } from "../components/space-name";
import { RunStatusBadge } from "../components/status-badge";
import { notificationRow } from "../lib/notification-row";
import { useMarkRead, useNotification } from "../hooks/use-notifications";
import { useAgents } from "../hooks/use-packages";
import { useCanReachInSpace } from "../hooks/use-can-reach";
import { useOverviewMode } from "../hooks/use-overview-mode";
import { useCurrentOrgId, useStudioScope } from "../hooks/use-scope";
import { scopeHeader } from "../lib/scoping-headers";
import { isQueryInFlight } from "../lib/query-state";

/** The page names the agents, and reaches its targets, in the notification's own space. */
export function NotificationDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  return (
    <ResourceReadSpace
      key={id}
      kind="notification"
      id={id}
      pending={<NotificationDetailSkeleton />}
    >
      <NotificationDetailBody id={id} />
    </ResourceReadSpace>
  );
}

function NotificationDetailBody({ id }: { id: string }) {
  const { t } = useTranslation(["common", "agents"]);
  const navigate = useNavigate();
  const canReach = useCanReachInSpace();
  const scope = useStudioScope();
  const { on: overview } = useOverviewMode();
  const query = useNotification(id);
  const { data: notification, error } = query;
  const { data: agents, isLoading: agentsLoading } = useAgents();
  const { mutate: markRead } = useMarkRead();
  const orgId = useCurrentOrgId();

  // Opening the page reads the notification, once per notification shown unread.
  // Marked read in its own space, which under « Tous les espaces » the address does not name.
  const notificationId = notification?.id;
  const notificationSpace = notification?.spaceId ?? null;
  const unread = notification?.read_at === null;
  useEffect(() => {
    if (!notificationId || !unread) return;
    markRead({
      params: {
        header: scopeHeader(orgId, notificationSpace),
        path: { id: notificationId },
      },
    });
  }, [notificationId, notificationSpace, unread, markRead, orgId]);

  // The title waits for the agent names, like the bell's rows: it never shows the raw id first.
  if (isQueryInFlight(query) || agentsLoading || !scope) return <NotificationDetailSkeleton />;
  if (error || !notification) {
    return (
      <UnreadableDetail
        kind="notification"
        id={id}
        error={error}
        pending={<NotificationDetailSkeleton />}
      />
    );
  }

  const agentNames = new Map(agents?.map((a) => [a.id, a.display_name ?? a.id]));
  const view = notificationRow(
    notification,
    (packageId) => agentNames.get(packageId),
    (target) => canReach(target, notification.spaceId),
    t,
    scope,
  );

  return (
    <div className="flex flex-col gap-4">
      <DetailBar
        title={view.title}
        icon={
          <span className="bg-muted text-muted-foreground flex size-10 shrink-0 items-center justify-center rounded-[10px]">
            <Bell className="size-5" />
          </span>
        }
        badge={view.status ? <RunStatusBadge status={view.status} /> : undefined}
        trail={[{ label: t("notifications.ariaLabel") }]}
        // In « Tous les espaces » the switcher does not name the space the page entered.
        spaces={
          overview ? (
            <SpaceNameOf spaceId={notification.spaceId} size="sm" className="shrink-0" />
          ) : undefined
        }
        meta={<span className="truncate">{view.meta}</span>}
        actions={
          view.target && (
            <HeaderActionButton onClick={() => navigate(view.target!)}>
              {t(view.targetLabel)}
            </HeaderActionButton>
          )
        }
      />
      <DetailSectionCard title={t("notifications.message")} icon={Bell}>
        <p className="text-sm break-words whitespace-pre-line">{view.message ?? view.title}</p>
      </DetailSectionCard>
    </div>
  );
}

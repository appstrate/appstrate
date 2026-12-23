// SPDX-License-Identifier: Apache-2.0

/**
 * A notification's own page (`/o/:org/s/:space/notifications/:id`), opened from the history's row
 * menu, and by a row whose target is closed to the reader: opening it marks the notification read.
 */

import { useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowUpRight } from "lucide-react";
import { useNowTick } from "@appstrate/ui/use-now-tick";
import { DetailBar } from "../components/detail-bar";
import { DetailSectionCard } from "../components/detail-section-card";
import { NotificationDetailSkeleton } from "../components/loading-skeletons";
import { NotificationTile } from "../components/notification-item";
import { PageActionsMenu } from "../components/page-actions-menu";
import { UnreadableDetail } from "../components/unreadable-detail";
import { ResourceReadSpace } from "../components/resource-read-space";
import { SpaceNameOf } from "../components/space-name";
import { notificationRow } from "../lib/notification-row";
import { useNotification, useReadWhenShown } from "../hooks/use-notifications";
import { useCanReachInSpace } from "../hooks/use-can-reach";
import { useCopyNotificationLink } from "../hooks/use-notification-link";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useOrgPath, useStudioScope } from "../hooks/use-scope";
import { formatDateField } from "../lib/format-date";
import { isQueryInFlight } from "../lib/query-state";

/** The page reads, and reaches its target, in the notification's own space. */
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
  const orgPath = useOrgPath();
  const canReach = useCanReachInSpace();
  const scope = useStudioScope();
  const spanning = useSpansSpaces();
  const copyLink = useCopyNotificationLink();
  const now = useNowTick();
  const query = useNotification(id);
  const { data: notification, error } = query;
  useReadWhenShown(notification);

  if (isQueryInFlight(query) || !scope) return <NotificationDetailSkeleton />;
  if (error || !notification) {
    return <UnreadableDetail kind="notification" id={id} error={error} />;
  }

  const view = notificationRow(
    notification,
    (target) => canReach(target, notification.spaceId),
    t,
    scope,
    now,
  );
  const { target } = view;
  const date = formatDateField(notification.createdAt);

  return (
    <div className="flex flex-col gap-4">
      <DetailBar
        title={view.title}
        icon={<NotificationTile subject={notification.subject} kind={view.kind} size="md" />}
        trail={[{ label: t("notifications.ariaLabel"), href: orgPath("me/notifications") }]}
        // In « Tous les espaces » the switcher does not name the space the page entered.
        spaces={
          spanning ? (
            <SpaceNameOf spaceId={notification.spaceId} size="sm" className="shrink-0" />
          ) : undefined
        }
        meta={
          <span className="truncate">
            {view.sender
              ? `${t("notifications.agentMessageFrom", { agent: view.sender })} · ${date}`
              : date}
          </span>
        }
        actions={
          <PageActionsMenu
            primary={{
              id: "open-target",
              // The message is read here already: what its target adds is the run.
              label: t(
                notification.type === "agent_message" ? "notifications.openRun" : view.action,
              ),
              icon: ArrowUpRight,
              to: target ?? undefined,
              hidden: target === null,
            }}
            actions={[copyLink(view)]}
          />
        }
      />
      <DetailSectionCard title={t("notifications.message")} icon={view.kind.icon}>
        <p className="text-sm break-words whitespace-pre-line">
          {view.fullDetail ?? view.detail ?? view.title}
        </p>
      </DetailSectionCard>
    </div>
  );
}

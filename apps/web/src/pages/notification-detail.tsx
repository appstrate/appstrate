// SPDX-License-Identifier: Apache-2.0

/**
 * A notification's own page (`/o/:org/s/:space/notifications/:id`), where a row leads when its
 * target is closed to the reader: opening it marks the notification read.
 */

import { useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { DetailBar } from "../components/detail-bar";
import { DetailSectionCard } from "../components/detail-section-card";
import { HeaderActionButton } from "../components/header-action-button";
import { NotificationDetailSkeleton } from "../components/loading-skeletons";
import { NotificationTile } from "../components/notification-item";
import { UnreadableDetail } from "../components/unreadable-detail";
import { ResourceReadSpace } from "../components/resource-read-space";
import { SpaceNameOf } from "../components/space-name";
import { notificationRow } from "../lib/notification-row";
import { useNotification, useReadWhenShown } from "../hooks/use-notifications";
import { useCanReachInSpace } from "../hooks/use-can-reach";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useStudioScope } from "../hooks/use-scope";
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
  const navigate = useNavigate();
  const canReach = useCanReachInSpace();
  const scope = useStudioScope();
  const spanning = useSpansSpaces();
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
  );
  const { target } = view;
  const date = formatDateField(notification.createdAt);

  return (
    <div className="flex flex-col gap-4">
      <DetailBar
        title={view.title}
        icon={<NotificationTile subject={notification.subject} kind={view.kind} size="md" />}
        trail={[{ label: t("notifications.ariaLabel") }]}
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
          target && (
            <HeaderActionButton onClick={() => navigate(target)}>
              {/* The message is read here already: what its target adds is the run. */}
              {t(notification.type === "agent_message" ? "notifications.openRun" : view.action)}
            </HeaderActionButton>
          )
        }
      />
      <DetailSectionCard title={t("notifications.message")} icon={view.kind.icon}>
        <p className="text-sm break-words whitespace-pre-line">{view.detail ?? view.title}</p>
      </DetailSectionCard>
    </div>
  );
}

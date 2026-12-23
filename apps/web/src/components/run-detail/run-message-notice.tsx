// SPDX-License-Identifier: Apache-2.0

import { useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { ApiError } from "../../api/errors";
import { useNotificationHere, useReadWhenShown } from "../../hooks/use-notifications";
import { NOTIFICATION_PARAM } from "../../lib/notification-row";
import { isQueryInFlight } from "../../lib/query-state";
import { RetryAlert } from "../retry-alert";
import { SkeletonLine } from "../skeleton-line";

const PLACE = "mb-4";

/**
 * The message the run's agent sent the reader, in full, when the address names it
 * (`?notification=<id>`), its place held while it is read. Nothing for anyone else: a colleague
 * handed the address reads a 404.
 */
export function RunMessageNotice({ runId }: { runId: string }) {
  const { t } = useTranslation("common");
  const { search } = useLocation();
  const id = new URLSearchParams(search).get(NOTIFICATION_PARAM) ?? undefined;
  const query = useNotificationHere(id);
  const { data, error } = query;
  const notification = data?.type === "agent_message" && data.runId === runId ? data : null;
  useReadWhenShown(notification);
  if (isQueryInFlight(query)) {
    return (
      <Alert role="presentation" aria-busy="true" icon={MessageSquare} className={PLACE}>
        <AlertTitle>
          <SkeletonLine className="w-48" />
        </AlertTitle>
        <AlertDescription>
          <SkeletonLine className="w-3/4" />
        </AlertDescription>
      </Alert>
    );
  }
  if (!data && error && !(error instanceof ApiError && error.status === 404)) {
    return (
      <RetryAlert
        message={t("notifications.messageFailed")}
        onRetry={() => void query.refetch()}
        className={PLACE}
      />
    );
  }
  if (!notification?.payload) return null;
  const { title, message } = notification.payload;
  return (
    <Alert role="note" variant="info" icon={MessageSquare} className={PLACE}>
      <AlertTitle className="break-words">{title}</AlertTitle>
      <AlertDescription className="break-words whitespace-pre-line">{message}</AlertDescription>
    </Alert>
  );
}

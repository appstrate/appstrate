// SPDX-License-Identifier: Apache-2.0

import { useLocation } from "react-router";
import { MessageSquare } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { useNotificationHere, useReadWhenShown } from "../../hooks/use-notifications";
import { NOTIFICATION_PARAM } from "../../lib/notification-row";

/**
 * The message the run's agent sent the reader, in full, when the address names it
 * (`?notification=<id>`). Nothing for anyone else: a colleague handed the address reads a 404.
 */
export function RunMessageNotice({ runId }: { runId: string }) {
  const { search } = useLocation();
  const id = new URLSearchParams(search).get(NOTIFICATION_PARAM) ?? undefined;
  const { data } = useNotificationHere(id);
  const notification = data?.type === "agent_message" && data.runId === runId ? data : null;
  useReadWhenShown(notification);
  if (!notification?.payload) return null;
  const { title, message } = notification.payload;
  return (
    <Alert role="note" variant="info" icon={MessageSquare} className="mb-4">
      <AlertTitle className="break-words">{title}</AlertTitle>
      <AlertDescription className="break-words whitespace-pre-line">{message}</AlertDescription>
    </Alert>
  );
}

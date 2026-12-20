// SPDX-License-Identifier: Apache-2.0

import { TriangleAlertIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { THREAD_SIDE_PADDING_CLASS } from "./phone-text.ts";
import { useChatHost } from "./runtime-context.ts";

/**
 * A transcript read in part (a page or its stream failed once entries were held): said above the
 * thread, which stays mounted with its drafts and its messages on their way, until a retry reads it.
 */
export function ConversationReadBanner({
  onRetry,
  retrying,
}: {
  onRetry: () => void;
  retrying: boolean;
}) {
  const { t } = useChatHost();
  return (
    <div
      role="alert"
      data-testid="chat-conversation-read-failed"
      className={cn(
        "text-destructive bg-destructive/5 flex shrink-0 items-center gap-2 border-b py-2 text-sm",
        THREAD_SIDE_PADDING_CLASS,
      )}
    >
      <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">{t("conversation.readFailed.partial")}</span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onRetry}
        disabled={retrying}
        aria-busy={retrying}
      >
        {t("conversation.loadFailed.retry")}
      </Button>
    </div>
  );
}

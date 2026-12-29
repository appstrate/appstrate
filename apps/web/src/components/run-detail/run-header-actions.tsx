// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { MessageSquare, Play, Reply, Square } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../../lib/toolbar-button";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { HeaderActionButton } from "../header-action-button";

/** It gives up its words first, long before the deeds do: the exchange's name needs the room. */
function ChatLink({ href, label }: { href: string; label: string }) {
  return (
    <HeaderActionButton
      className={cn(TOOLBAR_PHONE_ICON, "@max-6xl/bar:size-8 @max-6xl/bar:p-0")}
      title={label}
      render={<Link to={href} />}
    >
      <MessageSquare />
      <span className={cn(TOOLBAR_PHONE_LABEL, "@max-6xl/bar:sr-only")}>{label}</span>
    </HeaderActionButton>
  );
}

/** A run's deeds in its page's header: each its icon alone where the header has no room for words. */
export function RunHeaderActions({
  chatHref,
  conversationHref,
  onReply,
  replyPending,
  canRerun,
  rerunRefusal,
  canCancel,
  rerunPending,
  cancelPending,
  onRerun,
  onCancel,
}: {
  /** The chat the run is a message of; absent for any other run. */
  conversationHref?: string;
  /** The run's exchange as its person's conversation in the chat; absent for any other reader. */
  chatHref?: string;
  /** Continues the run in a conversation; absent where the reader may not. */
  onReply: (() => void) | undefined;
  replyPending: boolean;
  canRerun: boolean;
  /** Why a re-run cannot start (switched off here, nothing published): said before the click. */
  rerunRefusal?: string | null;
  canCancel: boolean;
  rerunPending: boolean;
  cancelPending: boolean;
  onRerun: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("agents");

  return (
    <>
      {conversationHref && <ChatLink href={conversationHref} label={t("run.openConversation")} />}
      {chatHref && <ChatLink href={chatHref} label={t("run.openInChat")} />}
      {onReply && (
        <HeaderActionButton
          className={TOOLBAR_PHONE_ICON}
          onClick={onReply}
          disabled={replyPending}
          title={t("run.reply")}
        >
          <Reply className="text-primary" />
          <span className={TOOLBAR_PHONE_LABEL}>{t("run.reply")}</span>
        </HeaderActionButton>
      )}
      {canRerun && (
        <DisabledReasonTooltip reason={rerunRefusal}>
          <HeaderActionButton
            className={TOOLBAR_PHONE_ICON}
            onClick={onRerun}
            disabled={rerunPending || !!rerunRefusal}
            title={rerunRefusal ? undefined : t("run.rerun")}
          >
            <Play className="text-primary" />
            <span className={TOOLBAR_PHONE_LABEL}>{t("run.rerun")}</span>
          </HeaderActionButton>
        </DisabledReasonTooltip>
      )}
      {canCancel && (
        <HeaderActionButton
          className={TOOLBAR_PHONE_ICON}
          onClick={onCancel}
          disabled={cancelPending}
          title={t("btn.cancel")}
        >
          <Square className="text-destructive" />
          <span className={TOOLBAR_PHONE_LABEL}>{t("btn.cancel")}</span>
        </HeaderActionButton>
      )}
    </>
  );
}

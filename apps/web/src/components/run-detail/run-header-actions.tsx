// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { MessageSquare, Play, Reply, Square } from "lucide-react";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../../lib/toolbar-button";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { HeaderActionButton } from "../header-action-button";

/** A run's deeds in its page's header: each its icon alone where the header has no room for words. */
export function RunHeaderActions({
  conversationHref,
  inChat,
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
  /** The reader's conversation with the agent it is a message of, or the one that `starts` from it. */
  inChat?: { href: string; starts: boolean } | undefined;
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
  const toChat = t(inChat?.starts ? "run.discussInChat" : "run.openInChat");

  return (
    <>
      {inChat && (
        <HeaderActionButton
          className={TOOLBAR_PHONE_ICON}
          title={toChat}
          render={<Link to={inChat.href} />}
        >
          <MessageSquare />
          <span className={TOOLBAR_PHONE_LABEL}>{toChat}</span>
        </HeaderActionButton>
      )}
      {conversationHref && (
        <HeaderActionButton
          className={TOOLBAR_PHONE_ICON}
          title={t("run.openConversation")}
          render={<Link to={conversationHref} />}
        >
          <MessageSquare />
          <span className={TOOLBAR_PHONE_LABEL}>{t("run.openConversation")}</span>
        </HeaderActionButton>
      )}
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

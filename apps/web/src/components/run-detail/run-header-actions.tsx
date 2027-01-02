// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { MessageSquare, Play, Reply, Square } from "lucide-react";
import {
  TOOLBAR_PHONE_ICON,
  TOOLBAR_PHONE_LABEL,
  TOOLBAR_YIELDING_ICON,
  TOOLBAR_YIELDING_LABEL,
} from "../../lib/toolbar-button";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { HeaderActionButton } from "../header-action-button";

/** A run's deeds in its page's header: each its icon alone where the header has no room for words. */
export function RunHeaderActions({
  toChat,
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
  /** The way to the conversation the run is a message of, or to the one it may start. */
  toChat?: { href: string; label: string } | undefined;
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
      {toChat && (
        <HeaderActionButton
          className={TOOLBAR_YIELDING_ICON}
          title={toChat.label}
          render={<Link to={toChat.href} />}
        >
          <MessageSquare />
          <span className={TOOLBAR_YIELDING_LABEL}>{toChat.label}</span>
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
            pending={rerunPending}
            disabled={!!rerunRefusal}
            title={rerunRefusal ? undefined : t("run.rerun")}
          >
            {!rerunPending && <Play className="text-primary" />}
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

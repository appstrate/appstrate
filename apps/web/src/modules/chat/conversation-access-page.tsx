// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useSessionDetail } from "@appstrate/module-chat/unread";
import { ErrorState } from "../../components/page-states";
import { ChatAccessSummary } from "./chat-access-summary";
import { PanelPage, PanelPageTitle, type PanelNav } from "../../components/side-panel/panel-page";

/** What the assistant may do for the reader in this conversation, judged on its own scope. */
export function ConversationAccessPage({
  conversationId,
  nav,
}: {
  conversationId: string | null;
  nav: PanelNav;
}) {
  const { t } = useTranslation("chat");
  const { data, error } = useSessionDetail(conversationId);
  const unreadable = conversationId !== null && (data === null || (data === undefined && error));
  return (
    <PanelPage nav={nav}>
      <PanelPageTitle title={t("context.access.title")}>
        {t("context.access.subtitle")}
      </PanelPageTitle>
      {unreadable ? (
        <ErrorState error={error ?? undefined} compact />
      ) : (
        <div className="px-4 py-4">
          <ChatAccessSummary conversation={conversationId === null ? null : data} />
        </div>
      )}
    </PanelPage>
  );
}

// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { FilesIcon, InfoIcon, LayersIcon, LayoutListIcon, WrenchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ConversationContextViews } from "@appstrate/module-chat/ui";
import { useAdmittingSpaces } from "../../hooks/use-spans-spaces";
import {
  isConversationSidebarTab,
  type ConversationSidebarTab,
} from "./conversation-sidebar-state";

/**
 * `chat:read` opens the page, not the runs and files two tabs list. A selected
 * tab the caller can no longer see resolves to the summary, which always stays, as do Tools and Info.
 */
export function useConversationTabs(selected: ConversationSidebarTab) {
  const { t } = useTranslation("chat");
  // Any space's grants: a conversation lists the runs and files of every space it acted in.
  const runs = useAdmittingSpaces("runs", "chat").length > 0;
  const files = useAdmittingSpaces("files", "chat").length > 0;
  const tabs = useMemo(() => {
    const readable: Record<ConversationSidebarTab, boolean> = {
      summary: true,
      agents: runs,
      files,
      tools: true,
      info: true,
    };
    return (
      [
        { id: "summary", Icon: LayoutListIcon, label: t("context.tabs.summary") },
        { id: "agents", Icon: LayersIcon, label: t("common:nav.agents") },
        { id: "files", Icon: FilesIcon, label: t("common:nav.files") },
        { id: "tools", Icon: WrenchIcon, label: t("context.tabs.tools") },
        { id: "info", Icon: InfoIcon, label: t("context.tabs.info") },
      ] as const satisfies readonly {
        id: ConversationSidebarTab;
        Icon: typeof LayoutListIcon;
        label: string;
      }[]
    ).filter(({ id }) => readable[id]);
  }, [t, runs, files]);
  return {
    tabs,
    activeTab: tabs.find(({ id }) => id === selected) ?? tabs.find(({ id }) => id === "summary")!,
  };
}

/**
 * The context panel's tabs as a conversation's « … » lists them, the ones the caller can see:
 * `open` shows that conversation with the panel on the tab picked.
 */
export function useConversationContextViews(
  open: (conversationId: string, tab: ConversationSidebarTab) => void,
): ConversationContextViews {
  const { tabs } = useConversationTabs("summary");
  return useMemo(
    () => ({
      views: tabs,
      open: (conversationId, viewId) => {
        if (isConversationSidebarTab(viewId)) open(conversationId, viewId);
      },
    }),
    [tabs, open],
  );
}

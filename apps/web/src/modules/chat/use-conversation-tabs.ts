// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from "react";
import { FilesIcon, LayersIcon, MessageSquareIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ConversationContextViews } from "@appstrate/module-chat/ui";
import { useSessionAwaitingCreation } from "@appstrate/module-chat/session-creation";
import { useAdmittingSpaces } from "../../hooks/use-spans-spaces";
import {
  firstTab,
  isConversationSidebarTab,
  type ConversationSidebarTab,
} from "./conversation-sidebar-state";
import { useConversationFiles, useConversationRunsSummary } from "./use-conversation-lists";

/**
 * `chat:read` opens the page, not the runs and files two tabs list: only the tabs the caller may
 * read, Conversation always among them, last.
 */
function useReadableTabs() {
  const { t } = useTranslation("chat");
  // Any space's grants: a conversation lists the runs and files of every space it acted in.
  const runs = useAdmittingSpaces("runs", "chat").length > 0;
  const files = useAdmittingSpaces("files", "chat").length > 0;
  return useMemo(
    () => [
      ...(runs ? [{ id: "agents", Icon: LayersIcon, label: t("common:nav.agents") } as const] : []),
      ...(files ? [{ id: "files", Icon: FilesIcon, label: t("common:nav.files") } as const] : []),
      {
        id: "conversation",
        Icon: MessageSquareIcon,
        label: t("context.tabs.conversation"),
      } as const,
    ],
    [t, runs, files],
  );
}

/** What a tab's list holds: null when it could not be read, undefined while it is not known. */
const countOf = (total: number | undefined, error: unknown) => total ?? (error ? null : undefined);

/**
 * The panel's tabs with what each holds, and the one it shows (`tab`): the chosen one, else the first
 * that holds something when the panel opened, null until that is known. What the conversation does
 * while the panel is open never moves the reader to another tab.
 */
export function useConversationTabs(
  chosen: ConversationSidebarTab | null,
  conversationId: string | null,
  active: boolean,
) {
  const readable = useReadableTabs();
  const summary = useConversationRunsSummary(conversationId, active);
  const files = useConversationFiles(conversationId, active);
  const counts = {
    agents: countOf(summary.data?.total, summary.error),
    files: countOf(files.total, files.query.error),
    conversation: undefined,
  };
  const tabs = readable.map((tab) => ({ ...tab, count: counts[tab.id] }));

  const [opened, setOpened] = useState<{
    conversationId: string | null;
    tab: ConversationSidebarTab;
    /** The panel closed on it: it stays drawn on its way out, the next opening finds its own. */
    closed: boolean;
  } | null>(null);
  // The first message saves the conversation the panel is open on: still the same one, where a
  // conversation picked from the list is another.
  const saving = useSessionAwaitingCreation(conversationId);
  const same =
    opened &&
    (opened.conversationId === conversationId || (opened.conversationId === null && saving));
  const held =
    same && !(active && opened.closed) && tabs.some(({ id }) => id === opened.tab)
      ? opened.tab
      : null;
  const first = held ?? firstTab(tabs, conversationId !== null);
  if (active && first !== null && (held === null || opened?.conversationId !== conversationId)) {
    setOpened({ conversationId, tab: first, closed: false });
  } else if (!active && opened && !opened.closed) {
    setOpened({ ...opened, closed: true });
  }

  return {
    tabs,
    tab: tabs.find(({ id }) => id === chosen) ?? tabs.find(({ id }) => id === first) ?? null,
    /** How many agents go. */
    going: summary.data?.active ?? 0,
  };
}

/**
 * The context panel's tabs as a conversation's « … » lists them, the ones the caller can see:
 * `open` shows that conversation with the panel on the tab picked.
 */
export function useConversationContextViews(
  open: (conversationId: string, tab: ConversationSidebarTab) => void,
): ConversationContextViews {
  const views = useReadableTabs();
  return useMemo(
    () => ({
      views,
      open: (conversationId, viewId) => {
        if (isConversationSidebarTab(viewId)) open(conversationId, viewId);
      },
    }),
    [views, open],
  );
}

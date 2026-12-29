// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactElement } from "react";
import { ListX, Pencil, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSelectConversation, type NamedConversation } from "@appstrate/module-chat/unread";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import { $api } from "../../api/client";
import { MenuActionItem } from "../../components/menu-action";
import { RenameModal } from "../../components/rename-modal";
import { SpaceTilesOf } from "../../components/space-name";
import { useRenameConversation } from "../../hooks/use-mutations";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { scopeHeader } from "../../lib/scoping-headers";
import { useAgentConversationName } from "./use-agent-conversation-name";

/**
 * The « … » of a conversation with an agent, `children` its trigger, on its row as in the header.
 * Nothing here deletes it: its runs are the agent's. The chat list follows what it does by its own
 * event.
 */
export function AgentConversationMenu({
  conversation,
  active,
  inHeader = false,
  children,
}: {
  conversation: NamedConversation;
  /** It is the one open: taken off the list, it leaves its place to a new conversation. */
  active: boolean;
  /** The way to its runs stands beside it. */
  inHeader?: boolean;
  children: ReactElement;
}) {
  const { t } = useTranslation(["chat", "agents", "common"]);
  const { id, spaceId, runId, agent, title } = conversation;
  const name = useAgentConversationName()(conversation);
  const runHref = useRunPageLink()({ id: runId, spaceId, packageId: agent.packageId });
  const select = useSelectConversation();
  const [renaming, setRenaming] = useState(false);
  const rename = useRenameConversation();
  // On the mutation itself: the list may lose the row, and this menu with it, before the answer.
  const unlist = $api.useMutation("patch", "/api/conversations/{id}", {
    onSuccess: () => active && select?.(null),
  });
  const params = { path: { id }, header: scopeHeader({ spaceId }) };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={children} />
        <DropdownMenuContent align="end" className="min-w-40 md:max-w-64" sheetTitle={name}>
          <DropdownMenuLabel
            data-testid="chat-menu-spaces"
            className="text-muted-foreground flex min-w-0 font-normal"
          >
            <SpaceTilesOf spaceIds={[spaceId]} interactive={false} />
          </DropdownMenuLabel>
          <MenuActionItem
            action={{
              id: "rename",
              label: t("common:btn.rename"),
              icon: Pencil,
              onSelect: () => setRenaming(true),
            }}
          />
          {!inHeader && runHref && (
            <MenuActionItem
              action={{
                id: "open-in-runs",
                label: t("agentConversation.openInRuns"),
                icon: Play,
                to: runHref,
              }}
            />
          )}
          <MenuActionItem
            action={{
              id: "unlist",
              label: t("agentConversation.unlist"),
              icon: ListX,
              onSelect: () => unlist.mutate({ params, body: { listed: false } }),
            }}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameModal
        open={renaming}
        onClose={() => setRenaming(false)}
        title={t("agents:conversation.rename")}
        value={title ?? ""}
        placeholder={name}
        maxLength={200}
        onSave={async (next) => {
          await rename.mutateAsync({ params, body: { title: next } });
        }}
      />
    </>
  );
}

// SPDX-License-Identifier: Apache-2.0

import { useState, type Dispatch } from "react";
import { FilesIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Waiting } from "../../components/loading-skeletons";
import { EmptyState, ErrorState } from "../../components/page-states";
import { useDebouncedValue } from "../../hooks/use-debounced-value";
import type { FileDto } from "../../hooks/use-files";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { ConversationFileRow, ConversationFileRowSkeleton } from "./conversation-file-row";
import type { ConversationSidebarAction } from "./conversation-sidebar-state";
import { LARGE_LIST, PanelGroups, PanelListFooter, PanelListToolbar } from "./panel-list-toolbar";
import { readShown, useConversationFiles } from "./use-conversation-lists";

type FilesFilter = "all" | FileDto["purpose"];

const NONE_KEPT: Record<FilesFilter, string> = {
  all: "context.files.empty",
  agent_output: "context.files.noneProduced",
  user_upload: "context.files.noneAttached",
};

interface ConversationFilesProps {
  conversationId: string | null;
  active: boolean;
  dispatch: Dispatch<ConversationSidebarAction>;
}

/** The files of a conversation: those attached to it, those its agents produced. */
export function ConversationFiles({ conversationId, ...props }: ConversationFilesProps) {
  const { t } = useTranslation("chat");
  if (!conversationId) {
    return <EmptyState message={t("context.unsaved")} icon={FilesIcon} compact />;
  }
  // Another conversation starts from its whole list, without the search made in the one before.
  return <FilesOf key={conversationId} conversationId={conversationId} {...props} />;
}

/** The whole list decides of the toolbar and the groups; a search or a filter is a read of its own. */
function FilesOf({
  conversationId,
  active,
  dispatch,
}: ConversationFilesProps & { conversationId: string }) {
  const { t } = useTranslation("chat");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilesFilter>("all");
  const typed = search.trim();
  // The search asks once the typing pauses; clearing it asks at once.
  const paused = useDebouncedValue(typed);
  const asked = typed && paused;

  const large = (useConversationFiles(conversationId, active).total ?? 0) > LARGE_LIST;
  const { query, files, total, named } = useConversationFiles(
    conversationId,
    active,
    large ? { search: asked, purpose: filter === "all" ? undefined : filter } : {},
  );
  const agentName = useRunAgentName({ spanning: true, enabled: active });

  const row = (file: FileDto) => (
    <ConversationFileRow
      key={file.id}
      file={file}
      named={named}
      grouped={large}
      agentName={agentName}
      onSelect={(picked) => dispatch({ type: "open-page", page: { kind: "file", file: picked } })}
    />
  );
  const read = readShown(query);
  // Not yet answered, or held while the panel is closed; the empty answer kept from the search
  // before says nothing of this one.
  const waiting = read === "pending" || (files.length === 0 && query.isPlaceholderData);
  return (
    <div className="pb-2">
      {large ? (
        <PanelListToolbar<FilesFilter>
          search={search}
          onSearchChange={setSearch}
          searchLabel={t("context.files.search")}
          filter={filter}
          onFilterChange={setFilter}
          filters={[
            { value: "all", label: t("context.files.filter.all") },
            { value: "agent_output", label: t("context.files.filter.produced") },
            { value: "user_upload", label: t("context.files.filter.attached") },
          ]}
        />
      ) : null}
      {read === "error" ? (
        <ErrorState error={query.error} compact />
      ) : waiting ? (
        <Waiting>
          <ConversationFileRowSkeleton />
          <ConversationFileRowSkeleton />
          <ConversationFileRowSkeleton />
        </Waiting>
      ) : files.length === 0 ? (
        <EmptyState
          message={t(large && asked ? "context.files.noMatch" : NONE_KEPT[large ? filter : "all"])}
          icon={FilesIcon}
          compact
        />
      ) : large ? (
        <PanelGroups rows={files} dateOf={(file) => file.createdAt}>
          {row}
        </PanelGroups>
      ) : (
        files.map(row)
      )}
      <PanelListFooter query={query} loaded={files.length} total={total} />
    </div>
  );
}

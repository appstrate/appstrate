// SPDX-License-Identifier: Apache-2.0

import type { Dispatch } from "react";
import { FilesIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { EmptyState, ErrorState } from "../../components/page-states";
import { TextSkeleton } from "../../components/loading-skeletons";
import { ConversationFileRow } from "./conversation-file-row";
import type { ConversationSidebarAction } from "./conversation-sidebar-state";
import { readShown, useConversationFiles } from "./use-conversation-lists";

/** The files of a conversation: those attached to it, those its agents produced. */
export function ConversationFiles({
  conversationId,
  active,
  dispatch,
}: {
  conversationId: string | null;
  active: boolean;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const { query, files, named } = useConversationFiles(conversationId, active);

  if (!conversationId) {
    return <EmptyState message={t("context.unsaved")} icon={FilesIcon} compact />;
  }
  const read = readShown(query);
  if (read === "error") return <ErrorState error={query.error} compact />;
  // Pending covers a read not yet answered and one held while the panel is closed.
  if (read === "pending") return <TextSkeleton className="p-4" />;
  if (files.length === 0) {
    return <EmptyState message={t("context.files.empty")} icon={FilesIcon} compact />;
  }

  return (
    <div className="divide-y">
      {files.map((file) => (
        <ConversationFileRow
          key={file.id}
          file={file}
          named={named}
          onSelect={(picked) =>
            dispatch({ type: "open-page", page: { kind: "file", file: picked } })
          }
        />
      ))}
    </div>
  );
}

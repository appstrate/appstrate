// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { MimeIcon } from "@appstrate/ui/components/mime-icon";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { SkeletonLine } from "../../components/skeleton-line";
import { SpaceNameOf } from "../../components/space-name";
import type { FileDto } from "../../hooks/use-files";
import type { useRunAgentName } from "../../hooks/use-run-agent-name";
import { formatBytes } from "../../lib/format-bytes";
import { formatDateField } from "../../lib/format-date";
import type { StoredSidebarFile } from "./conversation-sidebar-state";

const ROW_CLASS = "flex min-h-16 w-full items-center gap-3 px-4 py-3";

/** Whom a file comes from: the agent that produced it, where `agentName` names it, or who attached it. */
function useOrigin(file: FileDto, agentName: ReturnType<typeof useRunAgentName> | undefined) {
  const { t } = useTranslation(["chat", "agents"]);
  if (file.purpose === "agent_output") {
    return agentName?.({
      packageId: file.packageId,
      package_ephemeral: false,
      agent_name: file.agent_name ?? t("agents:runs.deletedAgent"),
    });
  }
  // An upload's own name and type are read by the one who made it alone: a file of another
  // member's run, handed to an agent of this conversation, comes without them.
  return file.capabilities.metadata
    ? t("context.files.attachedByReader")
    : t("context.files.attachedByOther");
}

/**
 * A file on one row of the context panel, wherever it lists files (the Files tab, an agent's
 * page): what it is, its size, its date unless a heading says it (`grouped`), whom it comes from,
 * its space when `named`. Without `agentName`, the agent is the page's own: the row leaves it out.
 */
export function ConversationFileRow({
  file,
  named,
  grouped = false,
  agentName,
  onSelect,
}: {
  file: FileDto;
  named: boolean;
  grouped?: boolean;
  agentName?: ReturnType<typeof useRunAgentName>;
  onSelect: (file: StoredSidebarFile) => void;
}) {
  const origin = useOrigin(file, agentName);
  const facts = [
    formatBytes(file.size),
    grouped ? null : formatDateField(file.createdAt, "date"),
    origin,
  ];
  return (
    <button
      type="button"
      className={cn(ROW_CLASS, "hover:bg-muted/50 isolate text-left transition-colors")}
      onClick={() => onSelect({ id: file.id, name: file.name, spaceId: file.spaceId })}
    >
      <span className="bg-muted flex size-8 shrink-0 items-center justify-center rounded-lg">
        <MimeIcon mime={file.mime} name={file.name} className="text-muted-foreground size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-foreground block truncate text-sm font-medium">{file.name}</span>
        {/* The space goes under the facts where both do not fit, rather than cut them. */}
        <span className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
          <span className="max-w-full min-w-0 truncate">{facts.filter(Boolean).join(" · ")}</span>
          {named && <SpaceNameOf spaceId={file.spaceId} className="max-w-full" />}
        </span>
      </span>
    </button>
  );
}

/** {@link ConversationFileRow} on its way. */
export function ConversationFileRowSkeleton() {
  return (
    <div className={ROW_CLASS}>
      <Skeleton className="size-8 shrink-0 rounded-lg" />
      <div className="min-w-0 flex-1">
        <SkeletonLine className="w-3/5 text-sm" />
        <SkeletonLine className="w-4/5 text-xs" />
      </div>
    </div>
  );
}

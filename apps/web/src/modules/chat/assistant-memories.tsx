// SPDX-License-Identifier: Apache-2.0

/** Every memory of the reader's assistant: who wrote each one, to correct, delete or clear. */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { BrainCircuit, Pencil, Trash2 } from "lucide-react";
import { memoryTitle } from "@appstrate/module-chat/memory-title";
import { Button } from "@appstrate/ui/components/button";
import { Textarea } from "@appstrate/ui/components/textarea";
import { ConfirmModal } from "../../components/confirm-modal";
import { DataTable, type DataColumn } from "../../components/data-table";
import { FormModal } from "../../components/form-modal";
import { ListToolbar } from "../../components/list-toolbar";
import { EmptyState, NoMatchState } from "../../components/page-states";
import { rowActionsColumn } from "../../components/row-actions-column";
import { CellDate, CellText } from "../../components/table-cells";
import { TableRowActions } from "../../components/table-row-actions";
import {
  useAssistantMemories,
  useClearAssistantMemories,
  useCorrectAssistantMemory,
  useDeleteAssistantMemory,
  type AssistantMemory,
} from "../../hooks/use-assistant";
import { useReachableSpaceLink } from "../../hooks/use-can-reach";
import { useChatPath, useStudioPath } from "../../hooks/use-scope";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { runRest } from "../../lib/addresses";
import { useLocalListParams } from "../../lib/list-params";
import { memoryText } from "../../lib/memory-items";
import { errorMessage } from "../../lib/mutation-error";
import { matchesSearch } from "../../lib/strings";

/** The server's own (`package-persistence.ts`): characters of a note, or of a keyed one. */
const MAX_NOTE = 2_000;
const MAX_KEYED = 20_000;

export function AssistantMemories({
  assistantId,
  spaceId,
  enabled,
}: {
  assistantId: string;
  spaceId: string;
  /** Off: kept, and neither read nor written. */
  enabled: boolean;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const { data, isLoading, error } = useAssistantMemories(true);
  const titleOf = ({ key }: AssistantMemory) => key && memoryTitle(key, t);
  const nameOf = (memory: AssistantMemory) => titleOf(memory) ?? memoryText(memory.content);
  const memories = data?.data;
  const all = memories ?? [];
  const list = useLocalListParams();
  const shown = all.filter((memory) =>
    matchesSearch(list.search, [titleOf(memory), memoryText(memory.content)]),
  );
  const edited = useUrlModalTarget("memory", memories, ({ id }) => String(id));
  // Held apart from the list: deleted elsewhere, it stays open with what the reader typed.
  const [open, setOpen] = useState<AssistantMemory | null>(null);
  const listed = open !== null && all.some(({ id }) => id === open.id);
  if (edited.target ? edited.target !== open : listed) setOpen(edited.target ?? null);
  const [toDelete, setToDelete] = useState<AssistantMemory | null>(null);
  const [clearing, setClearing] = useState(false);
  const deletion = useDeleteAssistantMemory();
  const clear = useClearAssistantMemories();

  const columns: DataColumn<AssistantMemory>[] = [
    {
      id: "content",
      header: t("assistant.memoryContent"),
      width: 160,
      elastic: true,
      cell: (memory) => {
        const title = titleOf(memory);
        const text = memoryText(memory.content);
        return (
          <span className="flex min-w-0 flex-col">
            {title && <CellText strong>{title}</CellText>}
            <CellText strong={!title} title={text}>
              {text}
            </CellText>
          </span>
        );
      },
    },
    {
      id: "author",
      header: t("assistant.memoryAuthor"),
      width: 144,
      cell: (memory) => (
        <MemoryAuthor memory={memory} assistantId={assistantId} spaceId={spaceId} />
      ),
    },
    {
      id: "updated",
      header: t("assistant.memoryUpdated"),
      width: 160,
      align: "end",
      cell: ({ updatedAt }) => <CellDate value={updatedAt} />,
    },
    rowActionsColumn<AssistantMemory>((memory) => (
      <TableRowActions
        menuLabel={t("assistant.rowActions", { name: nameOf(memory) })}
        isPending={deletion.isPending && deletion.variables === memory.id}
        actions={[
          {
            id: "correct",
            label: t("assistant.memoryCorrect"),
            icon: Pencil,
            onSelect: () => edited.open(String(memory.id)),
          },
          {
            id: "delete",
            label: t("common:btn.delete"),
            icon: Trash2,
            destructive: true,
            onSelect: () => setToDelete(memory),
          },
        ]}
      />
    )),
  ];

  return (
    <>
      {enabled && data?.full && (
        <p className="text-warning mb-3 text-sm" role="status">
          {t("assistant.memoryFull")}
        </p>
      )}
      {all.length > 0 && (
        <ListToolbar
          search={{
            value: list.search,
            onChange: list.setSearch,
            placeholder: t("assistant.memorySearch"),
          }}
          actions={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              onClick={() => setClearing(true)}
            >
              {t("assistant.memoryClear")}
            </Button>
          }
        />
      )}
      <DataTable
        tableId="assistant-memories"
        label={t("assistant.memory")}
        columns={columns}
        rows={shown}
        rowKey={({ id }) => String(id)}
        rowAction={({ id }) => edited.open(String(id))}
        rowLabel={nameOf}
        isLoading={isLoading}
        failure={memories ? undefined : error}
        empty={
          all.length === 0 ? (
            <EmptyState icon={BrainCircuit} message={t("assistant.memoryEmpty")} compact />
          ) : (
            <NoMatchState message={t("assistant.memoryNoMatch")} onReset={list.reset} />
          )
        }
      />
      {open && (
        <CorrectMemory
          key={open.id}
          memory={open}
          gone={!listed}
          onClose={listed ? edited.close : () => setOpen(null)}
        />
      )}
      <ConfirmModal
        open={toDelete !== null}
        onClose={() => setToDelete(null)}
        title={t("assistant.memoryDeleteTitle")}
        description={toDelete ? nameOf(toDelete) : ""}
        confirmLabel={t("common:btn.delete")}
        isPending={deletion.isPending}
        onConfirm={() =>
          toDelete && deletion.mutate(toDelete.id, { onSuccess: () => setToDelete(null) })
        }
      />
      <ConfirmModal
        open={clearing}
        onClose={() => setClearing(false)}
        title={t("assistant.memoryClearTitle")}
        description={t("assistant.memoryClearConfirm", { count: all.length })}
        confirmLabel={t("assistant.memoryClear")}
        isPending={clear.isPending}
        onConfirm={() => clear.mutate(undefined, { onSuccess: () => setClearing(false) })}
      />
    </>
  );
}

/** The conversation or the run that wrote it, where it opens for the reader; else the reader. */
function MemoryAuthor({
  memory: { chat_session_id, scheduleId, runId },
  assistantId,
  spaceId,
}: {
  memory: AssistantMemory;
  assistantId: string;
  spaceId: string;
}) {
  const { t } = useTranslation("chat");
  const chat = useChatPath();
  const studio = useStudioPath();
  const reachable = useReachableSpaceLink();
  if (chat_session_id === null && runId === null) {
    return <CellText>{t("assistant.memoryByYou")}</CellText>;
  }
  const label = t(
    chat_session_id !== null
      ? "assistant.memoryByConversation"
      : scheduleId !== null
        ? "assistant.memoryBySchedule"
        : "assistant.memoryByRun",
  );
  const to =
    chat_session_id !== null
      ? chat(chat_session_id, "all")
      : reachable(studio(runRest(assistantId, runId!)), spaceId);
  if (!to) return <CellText>{label}</CellText>;
  return (
    <Link
      to={to}
      title={label}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring relative z-10 min-w-0 truncate rounded-sm text-xs underline underline-offset-2 outline-none focus-visible:ring-2"
    >
      {label}
    </Link>
  );
}

function CorrectMemory({
  memory,
  gone,
  onClose,
}: {
  memory: AssistantMemory;
  gone: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation("chat");
  const correction = useCorrectAssistantMemory();
  const stored = memoryText(memory.content);
  const [text, setText] = useState(stored);
  return (
    <FormModal
      title={memory.key ? memoryTitle(memory.key, t) : t("assistant.memoryCorrect")}
      className="sm:max-w-2xl"
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        correction.mutate({ id: memory.id, content: text }, { onSuccess: onClose });
      }}
      submitDisabled={gone || !text.trim() || text === stored}
      isPending={correction.isPending}
      error={
        gone
          ? t("assistant.memoryGone")
          : correction.error
            ? errorMessage(correction.error)
            : undefined
      }
    >
      <Textarea
        aria-label={t("assistant.memoryContent")}
        value={text}
        maxLength={memory.key === null ? MAX_NOTE : MAX_KEYED}
        rows={8}
        className="max-h-[50dvh]"
        onChange={(event) => setText(event.target.value)}
      />
    </FormModal>
  );
}

// SPDX-License-Identifier: Apache-2.0

/**
 * What the assistant wrote in its memory, in view under its activity's line: one line of what it
 * keeps, changed or erased. A line of the last reply offers « Supprimer »; My assistant, which
 * lists every memory, is where an older one is found.
 */

import { useRef, useState, useSyncExternalStore } from "react";
import { useAuiState } from "@assistant-ui/react";
import { BrainIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import { ActivityLabel, ActivityLine } from "@appstrate/ui/transcript/activity-line";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { memoryTitle } from "./memory-title.ts";
import { memoryWriteOf, type MemoryWrite } from "./memory-write.ts";
import { useChatHost } from "./runtime-context.ts";

const LINE_KEY = {
  written: "memory.written",
  changed: "memory.changed",
  deleted: "memory.deleted",
} as const;

/** Deleted from a line, this page life: no line of the same memory offers it again. */
const deletedHere = new Set<number>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function MemoryLine({ memory }: { memory: MemoryWrite }) {
  const { t, deleteMemory } = useChatHost();
  const lastReply = useAuiState((s) => s.message.isLast);
  const line = useRef<HTMLSpanElement>(null);
  const isDeleted = () => deletedHere.has(memory.id);
  const deleted = useSyncExternalStore(subscribe, isDeleted, isDeleted);
  const [deleting, setDeleting] = useState(false);
  const action = deleted ? "deleted" : memory.action;
  const text = memory.text?.replace(/\s+/g, " ").trim();
  const said = [memory.key && memoryTitle(memory.key, t), text].filter(Boolean).join(" · ");

  const remove = async () => {
    if (!deleteMemory || deleting) return;
    setDeleting(true);
    try {
      await deleteMemory(memory.id);
      deletedHere.add(memory.id);
      for (const listener of listeners) listener();
      // The button that held the focus is gone; the focus reads the line.
      line.current?.focus();
    } catch {
      // The host says why.
    } finally {
      setDeleting(false);
    }
  };

  return (
    <ActivityLine lead={<BrainIcon aria-hidden />}>
      <span
        ref={line}
        tabIndex={-1}
        title={text || undefined}
        className="flex min-w-0 outline-none"
      >
        <ActivityLabel>
          {said ? `${t(LINE_KEY[action])} · ${said}` : t(LINE_KEY[action])}
        </ActivityLabel>
      </span>
      {deleteMemory && lastReply && action !== "deleted" && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="memory-delete"
          aria-label={t("memory.deleteLabel")}
          aria-disabled={deleting}
          onClick={() => void remove()}
          className="text-muted-foreground desktop-pointer:h-6 h-10 shrink-0 gap-1 px-2 text-xs font-normal"
        >
          {deleting && <Spinner className="size-3" />}
          {t("memory.delete")}
        </Button>
      )}
    </ActivityLine>
  );
}

export function MemoryBreakout({ item }: { item: ToolCallItem }) {
  const memory = item.state === "success" ? memoryWriteOf(item) : null;
  return memory && <MemoryLine memory={memory} />;
}

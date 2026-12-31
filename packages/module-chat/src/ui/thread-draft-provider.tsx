// SPDX-License-Identifier: Apache-2.0

/** The message being written in a thread, which takes files over all of it. */

import { useSyncExternalStore, type ReactNode } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { ComposerDropArea } from "@appstrate/ui/composer/drop-area";
import { draftInQueue, waitsForReply, type MessageQueue } from "./message-queue.ts";
import { useChatHost } from "./runtime-context.ts";
import { ThreadDraftContext } from "./thread-draft.ts";
import { useAssistantComposer } from "./use-assistant-composer.ts";

export function ThreadDraftProvider({
  draftKey,
  queue,
  children,
}: {
  draftKey: string;
  queue: MessageQueue;
  children: ReactNode;
}) {
  const { t } = useChatHost();
  const aui = useAui();
  const running = useAuiState((s) => s.thread.isRunning);
  const { items } = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  const draft = useAssistantComposer({
    draftKey,
    // While a turn runs the draft joins the queue, which is sent as one message.
    leavingAs: (text) => (running ? draftInQueue(items, text) : text),
    heldBy: ({ text, files }) =>
      running && waitsForReply({ text, hasFiles: files.length > 0 })
        ? t("composer.waitsForReply")
        : undefined,
    send: (message, text) => {
      if (running) queue.add(text);
      else aui.thread().append(message);
    },
  });
  return (
    <ThreadDraftContext value={draft}>
      <ComposerDropArea
        attach={draft.composer.attach}
        label={t("composer.dropHere")}
        className="h-full min-h-0"
      >
        {children}
      </ComposerDropArea>
    </ThreadDraftContext>
  );
}

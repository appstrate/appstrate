// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";
import type { CompleteAttachment } from "@assistant-ui/react";
import { isWritten, type Draft, type StoredFile } from "@appstrate/ui/composer/drafts";
import type { FilePlace } from "@appstrate/ui/composer/files";
import { useComposer, type Composer } from "@appstrate/ui/composer/use-composer";
import { UPLOAD_MAX_BYTES } from "@appstrate/core/storage";
import { useConversationScope, useConversationTurnCan } from "./conversation-scope.ts";
import { namesSeveralAgents } from "./directive-send.ts";
import { useChatHost, type AttachUnavailable } from "./runtime-context.ts";

const ATTACH_UNAVAILABLE_KEY: Record<AttachUnavailable, string> = {
  loading: "composer.attachUnavailable",
  error: "composer.attachError",
  preview: "composer.attachPreview",
};

/** The message itself: the assistant has no fields. */
const PLACES: readonly FilePlace[] = [
  { id: null, limits: { multiple: true, maxSize: UPLOAD_MAX_BYTES } },
];

/** What a thread appends for a message. */
const appendOf = ({ text, files }: { text: string; files: readonly StoredFile[] }) => ({
  content: text.trim() ? [{ type: "text" as const, text }] : [],
  attachments: files.map(({ uri, name, type }): CompleteAttachment => {
    const file = { type: "file" as const, data: uri, mimeType: type, filename: name };
    return {
      id: uri,
      type: "file",
      name,
      contentType: type,
      status: { type: "complete" },
      content: [file],
    };
  }),
});

const alone = (text: string) => text;

/** The draft `draftKey`, for the assistant. Its files go to the person's own space, whatever the conversation reads. */
export function useAssistantComposer({
  draftKey,
  leavingAs = alone,
  heldBy,
  send,
}: {
  draftKey: string;
  /** The message its text leaves in. */
  leavingAs?: (text: string) => string;
  /** Why it does not leave now. */
  heldBy: (draft: Draft) => string | undefined;
  /** The draft is over. */
  send: (message: ReturnType<typeof appendOf>, text: string) => void;
}): { composer: Composer; message: string } {
  const { t, lang, drafts, attachTarget } = useChatHost();
  const canWrite = useConversationTurnCan()("chat:write");
  // The turn carries the limit and its files go to its spaces: none leaves before the change lands.
  const limitPending = useConversationScope().pending;
  const now = () => drafts.get(draftKey);
  const draft = useSyncExternalStore(drafts.subscribe, now, now);
  const message = leavingAs(draft.text);
  const blocked = () => {
    if (limitPending) return t("composer.limit.pending");
    return namesSeveralAgents(message) ? t("composer.oneAgentOnly") : heldBy(draft);
  };
  const composer = useComposer({
    drafts,
    draftKey,
    recipient: "assistant",
    places: canWrite ? PLACES : [],
    space:
      "spaceId" in attachTarget
        ? { id: attachTarget.spaceId, name: t("settings:spaces.personal.title") }
        : { unavailable: t(ATTACH_UNAVAILABLE_KEY[attachTarget.unavailable]) },
    blocked: isWritten(draft) && blocked(),
    t,
    locale: lang,
    send: (written) => {
      drafts.end(draftKey);
      send(appendOf(written), written.text);
    },
  });
  return { composer, message };
}

// SPDX-License-Identifier: Apache-2.0

/** The `composer` of the library's field, over a text the page holds instead of the library. */

import { useSyncExternalStore, type ReactNode } from "react";
import { AuiConfig, AuiProvider, useAui } from "@assistant-ui/react";
import type { ComposerMethods, ComposerState } from "@assistant-ui/core/store";
import { resource } from "@assistant-ui/tap";

interface DraftScope {
  subscribe: (listener: () => void) => () => void;
  /** The text as it is now. */
  read: () => string;
  write: (text: string) => void;
  /** Escape in the field stops something. */
  canCancel: boolean;
  cancel: () => void;
}

const REST = {
  isEditing: true,
  canSend: false,
  attachmentAccept: "",
  attachments: [],
  role: "user",
  runConfig: {},
  // Not "thread": the library's field takes the focus at each `thread.runStart` for that one alone.
  type: "edit",
  dictation: undefined,
  quote: undefined,
  queue: [],
  submission: undefined,
  inTransit: undefined,
} satisfies Omit<ComposerState, "text" | "isEmpty" | "canCancel">;

const unsupported = (): never => {
  throw new Error("module-chat: the page's draft holds this, not the library's composer");
};

// Never memoized: a new object at each render is what wakes the readers of `s.composer`.
const DraftComposer = resource(
  ({ read, write, canCancel, cancel }: DraftScope): ComposerMethods => ({
    // Reads the draft at each call: the field compares it with what it shows, at any time.
    getState: () => {
      const text = read();
      return { ...REST, text, isEmpty: text.trim() === "", canCancel };
    },
    setText: write,
    cancel,
    setRole: unsupported,
    setRunConfig: unsupported,
    addAttachment: unsupported,
    clearAttachments: unsupported,
    attachment: unsupported,
    reset: unsupported,
    send: unsupported,
    startDictation: unsupported,
    stopDictation: unsupported,
    beginEdit: unsupported,
    setQuote: unsupported,
    queueItem: unsupported,
  }),
);

/** `children` with that composer. One field per draft: key what holds it, or its undo crosses them. */
export function DraftComposerScope({ children, ...scope }: DraftScope & { children: ReactNode }) {
  // Not in the resource, which draws a write from outside too late: a key typed first erases it.
  useSyncExternalStore(scope.subscribe, scope.read, scope.read);
  return (
    <AuiProvider extends={useAui()} config={AuiConfig({ composer: DraftComposer(scope) })}>
      {children}
    </AuiProvider>
  );
}

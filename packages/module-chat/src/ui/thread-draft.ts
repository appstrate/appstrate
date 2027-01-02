// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from "react";
import type { Composer } from "@appstrate/ui/composer/use-composer";

/** The message being written in a thread. */
export interface ThreadDraft {
  composer: Composer;
  /** What it leaves in, the messages queued before it included. */
  message: string;
}

export const ThreadDraftContext = createContext<ThreadDraft | null>(null);

export function useThreadDraft(): ThreadDraft {
  const draft = useContext(ThreadDraftContext);
  if (!draft) throw new Error("module-chat: no thread to write in (render inside <Thread>)");
  return draft;
}

// SPDX-License-Identifier: Apache-2.0

/**
 * The words a transcript is drawn with. The package carries no i18n runtime: each host (the run
 * Journal, the chat) provides one translate function, bound to the namespace both read (`chat`,
 * whose `tool.*`, `reasoning.*` and `transcript.*` families these components name, beside the run
 * statuses' `common:status.*`), and the language numbers and durations are written in.
 */

import { createContext, useContext } from "react";

export type TranscriptTranslate = (key: string, params?: Record<string, string | number>) => string;

export interface TranscriptText {
  t: TranscriptTranslate;
  /** BCP 47 language of numbers and durations. */
  locale: string;
  /**
   * What the page calls the runs a transcript launches: a conversation its agents (default), a
   * run's own page runs.
   */
  runsAs?: "agents" | "runs";
}

/** Until a host provides one, a key reads as itself. */
export const TranscriptTextContext = createContext<TranscriptText>({
  t: (key) => key,
  locale: "en",
});

export function useTranscriptText(): TranscriptText {
  return useContext(TranscriptTextContext);
}

// SPDX-License-Identifier: Apache-2.0

/**
 * The words a transcript is drawn with: each host (the run Journal, the chat) binds `t` to the
 * namespace both read (`chat`, whose `tool.*`, `reasoning.*` and `transcript.*` families these
 * components name, beside the run statuses' `common:status.*`).
 */

import { createContext, useContext } from "react";
import type { Words } from "../words.ts";

export type TranscriptTranslate = Words["t"];

export interface TranscriptText extends Words {
  /** What the page calls the runs a transcript launches; `agents` by default. */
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

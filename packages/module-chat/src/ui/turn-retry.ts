// SPDX-License-Identifier: Apache-2.0

/**
 * Retrying a send the server refused. Pure, no React.
 *
 * The server stores a message only when it answers `202`. A send answered by any other status was
 * never stored: it is sent again as it was. A send whose answer never came (`status` 0) may or may
 * not be stored: its stored entry is looked for before sending it again.
 */

import { createContext, useContext } from "react";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import type { UserPart } from "@appstrate/ui/transcript/rows";

/** The refusal a send ends with when no answer reached the page. */
export const LOST_ANSWER = { status: 0 } as const;

/** The send's answer was lost: the server may hold the message. */
export function answerWasLost(refusal: unknown): boolean {
  return asRecordOrNull(refusal)?.status === 0;
}

function textOf(parts: readonly unknown[]): string {
  return parts
    .map((part) => {
      const record = asRecordOrNull(part);
      return record?.type === "text" && typeof record.content === "string" ? record.content : "";
    })
    .join("\n");
}

function filesOf(parts: readonly unknown[]): number {
  return parts.filter((part) => asRecordOrNull(part)?.type === "file").length;
}

/**
 * The id of the stored user entry that is `parts`: same text, same number of files, and not one of
 * `excluded` (the entries held before the send, and those other sends were accepted as). The first
 * such entry; `null` when none.
 */
export function storedEntryOfTurn(
  entries: readonly unknown[],
  parts: readonly UserPart[],
  excluded: ReadonlySet<string>,
): string | null {
  const text = textOf(parts);
  const files = filesOf(parts);
  for (const entry of entries) {
    const record = asRecordOrNull(entry);
    if (record?.kind !== "message" || record.role !== "user") continue;
    if (typeof record.id !== "string" || excluded.has(record.id)) continue;
    const stored = Array.isArray(record.parts) ? record.parts : [];
    if (textOf(stored) === text && filesOf(stored) === files) return record.id;
  }
  return null;
}

/** Sends the refused turn `localId` again; a no-op outside a conversation. */
export type ResendTurn = (localId: string) => void;

const TurnResendContext = createContext<ResendTurn>(() => {});

export const TurnResendProvider = TurnResendContext.Provider;

export function useResendTurn(): ResendTurn {
  return useContext(TurnResendContext);
}

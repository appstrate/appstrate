// SPDX-License-Identifier: Apache-2.0

/** What a call of the assistant's memory tools wrote. */

import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { asRecordOrNull } from "@appstrate/core/safe-json";

export interface MemoryWrite {
  id: number;
  key: string | null;
  action: "written" | "changed" | "deleted";
  /** What it now says; absent of a deletion, whose call names the memory alone. */
  text: string | null;
}

/** The write a settled call made, as its response says it, with the text the call sent. */
export function memoryWriteOf(item: Pick<ToolCallItem, "arguments" | "response">) {
  const said = asRecordOrNull(asRecordOrNull(item.response?.response)?.memory);
  const { id, key, action } = said ?? {};
  if (typeof id !== "number") return null;
  if (action !== "written" && action !== "changed" && action !== "deleted") return null;
  const content = action === "deleted" ? undefined : asRecordOrNull(item.arguments)?.content;
  return {
    id,
    key: typeof key === "string" ? key : null,
    action,
    text: content === undefined ? null : typeof content === "string" ? content : write(content),
  } satisfies MemoryWrite;
}

const write = (value: unknown) => JSON.stringify(value) ?? null;

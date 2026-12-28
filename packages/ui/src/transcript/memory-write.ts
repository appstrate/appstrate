// SPDX-License-Identifier: Apache-2.0

/** What a call of the platform's memory tools wrote. */

import { asRecordOrNull } from "@appstrate/core/safe-json";
import type { ToolCallItem } from "./transcript-rows.ts";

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

/** `text` when it is words: a structured value, which an agent may keep, has none. */
export function memoryWords(text: string | null): string | null {
  if (text === null) return null;
  try {
    return typeof JSON.parse(text) === "object" ? null : text;
  } catch {
    return text;
  }
}

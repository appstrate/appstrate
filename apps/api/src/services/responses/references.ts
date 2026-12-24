// SPDX-License-Identifier: Apache-2.0

/** The items of `input` that name an item of an earlier response instead of holding it. */

import { invalidRequest, notFound } from "../../lib/errors.ts";
import { readResponse, type RunReader } from "./follow.ts";
import { runOfItem } from "./items.ts";

/** The responses one request may refer to: each of them is read whole. */
export const MAX_REFERENCED_RESPONSES = 100;

/**
 * `input` with each `item_reference` replaced by the item it names, as a read of its response gives
 * it. An item of a response the caller may not read is a missing one.
 */
export async function resolveReferences(
  input: string | Record<string, unknown>[],
  readerOf: (runId: string) => RunReader,
): Promise<string | Record<string, unknown>[]> {
  if (typeof input === "string") return input;
  const outputs = new Map<string, Record<string, unknown>[]>();
  const resolved: Record<string, unknown>[] = [];
  for (const [position, item] of input.entries()) {
    if (item.type !== "item_reference") {
      resolved.push(item);
      continue;
    }
    const param = `input[${position}]`;
    const runId = runOfItem(String(item.id));
    if (runId && !outputs.has(runId)) {
      if (outputs.size === MAX_REFERENCED_RESPONSES) {
        throw invalidRequest(
          `\`input\` refers to more than ${MAX_REFERENCED_RESPONSES} responses: continue the last one with \`previous_response_id\``,
          param,
        );
      }
      outputs.set(runId, (await readResponse(readerOf(runId)))?.output ?? []);
    }
    const named = runId && outputs.get(runId)!.find(({ id }) => id === item.id);
    if (!named) throw notFound(`\`${param}\`: item '${String(item.id)}' not found`);
    resolved.push(named);
  }
  return resolved;
}

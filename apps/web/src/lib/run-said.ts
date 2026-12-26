// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { isFileUri, strippedDataUriName } from "@appstrate/core/file-uri";
import { asRecord } from "@appstrate/core/safe-json";
import { runInputWithheld } from "./run-external-tools";

export type RunSaid = {
  /** The person's words; `null` for none. */
  text: string | null;
  /** Why they cannot be shown: past their retention, or not the reader's role to read. */
  gone: "expired" | "withheld" | null;
  /** The names of the files sent inside the input itself, which are not stored: there is none to open. */
  inlineFileNames: string[];
};

const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

const inlineFileName = (value: unknown) =>
  typeof value === "string" ? strippedDataUriName(value) : null;

/** A value as a person reads it: a list of plain values one per line, any other structure as JSON. */
function valueText(value: unknown): string | null {
  const items = listed(value ?? "").filter((item) => !isFileUri(item) && !inlineFileName(item));
  const text = items.some((item) => typeof item === "object")
    ? JSON.stringify(value, null, 2)
    : items.join("\n");
  return text.trim() ? text : null;
}

/**
 * What a person said to launch `run`, its detail (`GET /api/runs/{id}`): an inline run's prompt, or
 * the value of its message field. `null` when they said nothing, as to a task agent: its
 * input is on the run's overview.
 */
export function runSaid(run: EnrichedRun, canReadAgent: boolean): RunSaid | null {
  const field = run.message_field;
  const inline = run.package_ephemeral;
  if (field === null && !inline) return null;
  const input = asRecord(run.input);
  const inlineFileNames = Object.values(input)
    .flatMap(listed)
    .flatMap((value) => inlineFileName(value) ?? []);
  if (inline) {
    const text = run.inline_prompt || null;
    return { text, gone: text ? null : "expired", inlineFileNames };
  }
  if (runInputWithheld(run, canReadAgent)) return { text: null, gone: "withheld", inlineFileNames };
  return { text: valueText(input[field!]), gone: null, inlineFileNames };
}

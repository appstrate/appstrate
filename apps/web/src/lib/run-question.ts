// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { extractFileIds, strippedDataUriName } from "@appstrate/core/file-uri";
import { asRecord, isPlainObject } from "@appstrate/core/safe-json";
import { launchedOnResultsAlone, runInputWithheld } from "./run-external-tools";

/** What an input says once its files and the earlier messages are set aside. */
export type AskedInput =
  { kind: "text"; text: string } | { kind: "values"; values: { name: string; text: string }[] };

export type RunQuestion = (
  | AskedInput
  | { kind: "inline"; prompt: string; input: AskedInput | null }
  /** An inline run whose prompt is past its retention. */
  | { kind: "expired" }
  /** The reader's role does not show what the agent was given. */
  | { kind: "withheld" }
  /** No input was recorded. */
  | { kind: "missing" }
  /** Nothing to say, and nothing missing: files, earlier messages or results of external tools alone. */
  | { kind: "none" }
) & {
  /** The application sent earlier messages with it. */
  history: boolean;
  /** The names of those sent inside the input itself, which are not stored: there is none to open. */
  inlineFileNames: string[];
};

/** `history` as an application sends it; a field of that name may hold anything else. */
const isEarlierExchange = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every((item) => isPlainObject(item) && "role" in item && "text" in item);

const listed = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

/** The names in the marks that stand for the files `value` held as `data:` URIs. */
const inlineFileNamesOf = (value: unknown): string[] =>
  listed(value).flatMap((item) => (typeof item === "string" && strippedDataUriName(item)) || []);

/** A field left empty says nothing. */
function isEmpty(value: unknown): boolean {
  if (typeof value === "string") return !value.trim();
  if (typeof value === "object" && value !== null) return Object.keys(value).length === 0;
  return value === null || value === undefined;
}

/** A value as a person reads it: a list of plain values one per line, any other structure as JSON. */
function valueText(value: unknown): string {
  const items = listed(value);
  return items.some((item) => typeof item === "object" && item !== null)
    ? JSON.stringify(value, null, 2)
    : items.join("\n");
}

function askedInput(fields: [string, unknown][]): AskedInput | null {
  const message = fields.find(([name]) => name === "message")?.[1];
  if (typeof message === "string") return { kind: "text", text: message };
  const values = fields.map(([name, value]) => ({ name, text: valueText(value) }));
  if (values.length > 1) return { kind: "values", values };
  return values[0] ? { kind: "text", text: values[0].text } : null;
}

/** What the person's side of the message `run` shows, `run` being its detail (`GET /api/runs/{id}`). */
export function runQuestion(run: EnrichedRun, canReadAgent: boolean): RunQuestion {
  const given = Object.entries(asRecord(run.input)).filter(([, value]) => !isEmpty(value));
  const kept = given.filter(([name, value]) => name !== "history" || !isEarlierExchange(value));
  const history = kept.length < given.length;
  const inlineFileNames = kept.flatMap(([, value]) => inlineFileNamesOf(value));
  const asked = askedInput(
    kept.filter(
      ([, value]) => extractFileIds(value).length === 0 && inlineFileNamesOf(value).length === 0,
    ),
  );

  const question = () => {
    if (run.package_ephemeral) {
      return run.inline_prompt
        ? ({ kind: "inline", prompt: run.inline_prompt, input: asked } as const)
        : ({ kind: "expired" } as const);
    }
    if (runInputWithheld(run, canReadAgent)) return { kind: "withheld" } as const;
    if (asked) return asked;
    return given.length > 0 || launchedOnResultsAlone(run, canReadAgent)
      ? ({ kind: "none" } as const)
      : ({ kind: "missing" } as const);
  };
  return { ...question(), history, inlineFileNames };
}

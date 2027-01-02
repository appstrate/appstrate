// SPDX-License-Identifier: Apache-2.0

import type { TranscriptEntry } from "@appstrate/core/transcript";
import { SKILL_DIRECTIVE, directivesOf, readableDirectives } from "./directives.ts";

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;
type Part = { type: string; text?: unknown };

/**
 * The text a person typed in a submitted message (its `text` parts, other kinds dropped), with
 * the skills and agents they named read as `/label` (`readableDirectives`). `omitAgent` drops the
 * agent directive: the request an agent launch is resolved with does not name the agent.
 */
export function submittedText(parts: readonly Part[], options?: { omitAgent?: boolean }) {
  return readableDirectives(
    parts
      .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join(""),
    options,
  ).trim();
}

/** The typed text of a user entry, directives as `/label`, every space and line break kept. */
export function userEntryText(
  parts: UserEntry["parts"],
  options?: { omitAgent?: boolean },
): string {
  return readableDirectives(
    parts.map((part) => (part.type === "text" ? part.content : "")).join(""),
    options,
  );
}

/**
 * The text a person wrote in a user entry, as an agent is sent it word for word; `undefined` when
 * they wrote none, the text of a message resuming after a connection being its card's. An agent
 * they named is left out: it says who the message is for.
 */
export function sentText(parts: UserEntry["parts"]): string | undefined {
  if (parts.some((part) => part.type === "integration_resumed")) return undefined;
  const text = userEntryText(parts, { omitAgent: true });
  return text.trim() ? text : undefined;
}

/**
 * The text a conversation is titled from: what the user typed, else the title of the agent launch
 * the entry carries.
 */
export function userEntryTitleText(parts: UserEntry["parts"]): string {
  const typed = userEntryText(parts).trim();
  if (typed) return typed;
  return parts.find((part) => part.type === "agent_launch")?.title ?? "";
}

/** The skills user texts cite (`:skill[…]{name=…}`), the last text first, each once. */
export function citedSkills(texts: readonly string[]): string[] {
  const cited = new Set<string>();
  for (const text of [...texts].reverse()) {
    for (const directive of directivesOf(text)) {
      if (directive.type === SKILL_DIRECTIVE) cited.add(directive.id);
    }
  }
  return [...cited];
}

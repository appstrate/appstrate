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

/** What a user entry says as a person reads it: its typed text, directives as `/label`. */
function userEntryText(parts: UserEntry["parts"]): string {
  return readableDirectives(
    parts.map((part) => (part.type === "text" ? part.content : "")).join(""),
  ).trim();
}

/**
 * The text a conversation is titled from: what the user typed, else the title of the agent launch
 * the entry carries.
 */
export function userEntryTitleText(parts: UserEntry["parts"]): string {
  const typed = userEntryText(parts);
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

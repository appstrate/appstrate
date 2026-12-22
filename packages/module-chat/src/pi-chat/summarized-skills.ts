// SPDX-License-Identifier: Apache-2.0

/**
 * The skills the model loaded in the part of a conversation a summary replaced, given back in one
 * message right after the summary. They are read off the stored entries alone, up to the summary's
 * own step, so the running turn and every later one send the same bytes while it stands. Pi's
 * `context` event adds the message to each request and to no session: the next summary never reads
 * it, and the skills it held are found again on the entries.
 */

import type { TranscriptEntry } from "@appstrate/core/transcript";
import { parseSkillUri, type SkillAddress } from "@appstrate/core/skill-address";
import type { ExtensionFactory, Message } from "@appstrate/runner-pi";
import { cutText, skillBlock } from "../prompt.ts";
import type { SummaryCheckpoint } from "./transcript-session.ts";

const MAX_TOKENS_PER_SKILL = 5_000;
const MAX_TOKENS = 25_000;

const GIVEN_LEAD =
  "You loaded these skills earlier in this conversation, and they still apply: follow each whenever it applies. One loaded again further down replaces its text here.";

const leftOut = (uris: readonly string[]) =>
  `Loaded earlier in this conversation and left out for room: load one again when it applies, at ${uris
    .map((uri) => `\`${uri}\``)
    .join(", ")}.`;

/** What {@link summarizedSkills} gives back, as one user message's text, and its tokens. */
export interface SummarizedSkills {
  text: string;
  tokens: number;
}

interface SkillRead {
  uri: string;
  address: SkillAddress;
  content: string;
}

/**
 * The `SKILL.md` a stored response holds whole. It opens with its front matter; a refusal, the
 * receipt of a file too large and the first block of a read by range are JSON.
 */
function readSkillMd(response: unknown): string | undefined {
  const content = (response as { content?: unknown } | null)?.content;
  const text = Array.isArray(content) ? (content[0] as { text?: unknown })?.text : undefined;
  return typeof text === "string" && text.startsWith("---") ? text : undefined;
}

/** The latest successful read of each package's `SKILL.md`, by package id, the oldest first. */
function skillReads(entries: readonly TranscriptEntry[]): Map<string, SkillRead> {
  const uris = new Map<string, unknown>();
  const reads = new Map<string, SkillRead>();
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    if (entry.role === "assistant") {
      for (const part of entry.parts) {
        if (part.type !== "tool_call") continue;
        uris.set(part.id, (part.arguments as { uri?: unknown } | null | undefined)?.uri);
      }
    } else if (entry.role === "tool") {
      for (const part of entry.parts) {
        const uri = uris.get(part.id);
        const address = typeof uri === "string" ? parseSkillUri(uri) : null;
        if (part.is_error || address?.path !== "SKILL.md") continue;
        const content = readSkillMd(part.response);
        if (content === undefined) continue;
        reads.delete(address.packageId);
        reads.set(address.packageId, { uri: uri as string, address, content });
      }
    }
  }
  return reads;
}

/** A read skill in its `<skill>` tag; its head alone, and how to read the rest, past the limit. */
function givenBlock(
  { uri, address, content }: SkillRead,
  tokensOf: (text: string) => number,
): string {
  const { packageId, definition } = address;
  const block = (text: string) =>
    skillBlock({ packageId, uri, version: null, served: { definition }, content: text });
  const whole = block(content);
  if (tokensOf(whole) <= MAX_TOKENS_PER_SKILL) return whole;
  const cut = (chars: number) =>
    `${block(cutText(content, chars))}\nOnly the start of \`${packageId}\` is shown: read its \`uri\` with \`read_resource\` for the whole of it.`;
  let low = 0;
  let high = content.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (tokensOf(cut(middle)) <= MAX_TOKENS_PER_SKILL) low = middle;
    else high = middle - 1;
  }
  return cut(low);
}

/**
 * The skills whose load `checkpoint` summarized away, most recently read first, except those its
 * kept history still holds and those the system prompt shows (`shown`). `room` is the tokens the
 * context has left before the next summary: they take at most half of it, so a summary always frees
 * room for the conversation to go on. One that does not fit is named with its URI.
 */
export function summarizedSkills(
  entries: readonly TranscriptEntry[],
  checkpoint: SummaryCheckpoint,
  {
    shown,
    room,
    estimateTokens,
  }: {
    shown: ReadonlySet<string>;
    room: number;
    estimateTokens: (message: Message) => number;
  },
): SummarizedSkills | undefined {
  const tokensOf = (text: string) =>
    estimateTokens({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
  const kept = skillReads(entries.slice(checkpoint.startIndex, checkpoint.stepIndex));
  let left = Math.min(MAX_TOKENS, Math.floor(room / 2));
  const blocks: string[] = [];
  const named: string[] = [];
  for (const [packageId, read] of [
    ...skillReads(entries.slice(0, checkpoint.startIndex)),
  ].reverse()) {
    if (kept.has(packageId) || shown.has(packageId)) continue;
    const block = givenBlock(read, tokensOf);
    const tokens = tokensOf(block);
    if (tokens > left) {
      named.push(read.uri);
      continue;
    }
    left -= tokens;
    blocks.push(block);
  }
  if (blocks.length === 0 && named.length === 0) return undefined;
  const text = [
    ...(blocks.length ? [GIVEN_LEAD, ...blocks] : []),
    ...(named.length ? [leftOut(named)] : []),
  ].join("\n\n");
  return { text, tokens: tokensOf(text) };
}

/** Adds what `current` resolves to right after the summary of every request that carries one. */
export function summarizedSkillsExtension(
  current: () => Promise<SummarizedSkills | undefined>,
): ExtensionFactory {
  return (pi) => {
    pi.on("context", async ({ messages }) => {
      const at = messages.findIndex((message) => message.role === "compactionSummary");
      const skills = at < 0 ? undefined : await current();
      if (!skills) return undefined;
      const { timestamp } = messages[at]!;
      return {
        messages: messages.toSpliced(at + 1, 0, {
          role: "user",
          content: [{ type: "text", text: skills.text }],
          timestamp,
        }),
      };
    });
  };
}

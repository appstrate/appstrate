// SPDX-License-Identifier: Apache-2.0

/**
 * What the model is given back right after a summary (`givenBackExtension`) of what the summary
 * replaced: the platform's sections (the user's role, their spaces, the notes in view) and the
 * skills it loaded. Read off the stored entries up to the summary's own step, so every request
 * sends the same bytes while it stands.
 */

import { platformBlock, type TranscriptEntry } from "@appstrate/core/transcript";
import { parseSkillUri, type SkillAddress } from "@appstrate/core/skill-address";
import {
  givenBackBudget,
  startThatFits,
  type GivenBack,
  type Message,
  type SummaryCheckpoint,
} from "@appstrate/runner-pi";
import { EVENT_SECTIONS, sectionsTold } from "./prompt.ts";
import { skillBlock } from "./skills-reading.ts";

const MAX_TOKENS_PER_SKILL = 5_000;

const SECTIONS_LEAD =
  "The start of this conversation was replaced by the summary above. What Appstrate had told you in it, as it last stood; a section told again further down replaces its text here.";

const GIVEN_LEAD =
  "You loaded these skills earlier in this conversation. They are shown as they were when you loaded them, and still apply: follow each whenever it applies. One loaded again further down replaces its text here.";

const leftOut = (uris: readonly string[]) =>
  `Loaded earlier in this conversation and left out for room: load one again when it applies, at ${uris
    .map((uri) => `\`${uri}\``)
    .join(", ")}.`;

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
  const cut = (start: string) =>
    `${block(start)}\nOnly the start of \`${packageId}\` is shown: read its \`uri\` with \`read_resource\` for the whole of it.`;
  return cut(
    startThatFits(content, (start) => tokensOf(cut(start)) <= MAX_TOKENS_PER_SKILL) ?? "…",
  );
}

interface GiveBackOptions {
  /** The packages whose `SKILL.md` the model holds anyway. */
  shown: ReadonlySet<string>;
  /** Whether the message may load a skill. */
  readsSkills: boolean;
  /** The tokens left before the next summary. */
  room: number;
  estimateTokens: (message: Message) => number;
}

const textTokens = ({ estimateTokens }: Pick<GiveBackOptions, "estimateTokens">, text: string) =>
  estimateTokens({ role: "user", content: [{ type: "text", text }], timestamp: 0 });

/**
 * What `checkpoint` replaced and the model still needs. The sections come back whatever they weigh,
 * so that a later message has only what changed to say again; the skills in what is left.
 */
export function afterSummary(
  entries: readonly TranscriptEntry[],
  checkpoint: SummaryCheckpoint,
  options: GiveBackOptions,
): GivenBack | undefined {
  const kept = sectionsTold(entries.slice(checkpoint.startIndex, checkpoint.stepIndex));
  const lost = [...sectionsTold(entries.slice(0, checkpoint.startIndex))].flatMap(([key, text]) =>
    !text || kept.has(key) || EVENT_SECTIONS.has(key) ? [] : [text],
  );
  const sections = lost.length > 0 ? platformBlock([SECTIONS_LEAD, ...lost]) : "";
  const told = sections ? textTokens(options, sections) : 0;
  const skills = options.readsSkills
    ? summarizedSkills(entries, checkpoint, { ...options, room: options.room - told })
    : undefined;
  if (!sections) return skills;
  return {
    text: skills ? `${sections}\n\n${skills.text}` : sections,
    tokens: told + (skills?.tokens ?? 0),
  };
}

/**
 * The skills whose load `checkpoint` summarized away, most recently read first, except those its
 * kept history holds or the model is shown anyway (`shown`), within the share of `room`, the tokens
 * left before the next summary, that may be given back.
 */
function summarizedSkills(
  entries: readonly TranscriptEntry[],
  checkpoint: SummaryCheckpoint,
  { shown, room, estimateTokens }: GiveBackOptions,
): GivenBack | undefined {
  const tokensOf = (text: string) => textTokens({ estimateTokens }, text);
  const kept = skillReads(entries.slice(checkpoint.startIndex, checkpoint.stepIndex));
  const budget = givenBackBudget(room);
  let given: GivenBack | undefined;
  let blocks: string[] = [];
  let named: string[] = [];
  /** Takes the message these make when it fits the budget. */
  const take = (nextBlocks: string[], nextNamed: string[]) => {
    const text = [
      ...(nextBlocks.length ? [GIVEN_LEAD, ...nextBlocks] : []),
      ...(nextNamed.length ? [leftOut(nextNamed)] : []),
    ].join("\n\n");
    const tokens = tokensOf(text);
    if (tokens > budget) return false;
    given = { text, tokens };
    blocks = nextBlocks;
    named = nextNamed;
    return true;
  };
  for (const [packageId, read] of [
    ...skillReads(entries.slice(0, checkpoint.startIndex)),
  ].reverse()) {
    if (kept.has(packageId) || shown.has(packageId)) continue;
    if (take([...blocks, givenBlock(read, tokensOf)], named)) continue;
    if (!take(blocks, [...named, read.uri])) break;
  }
  return given;
}

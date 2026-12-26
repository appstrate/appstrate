// SPDX-License-Identifier: Apache-2.0

// Which skills a chat turn injects. Pure and browser-safe: the UI imports it (src/ui/*), so no
// runtime import of the logger or any server module.

import type { InjectedSkill, InjectedSkills } from "@appstrate/core/chat-contract";
import type { ChatSkillStatus, ChatSkillStatusEntry } from "@appstrate/db/schema";

/** A skill's `SKILL.md` as injected: as the MCP Skills extension serves it at `uri`. */
export interface SkillContent {
  packageId: string;
  version: string | null;
  /** The `skill://` URI of its `SKILL.md`; a file of the skill sits next to it. */
  uri: string;
  content: string;
  /** Its claim entry: what `resources/read` serves this turn. */
  served: InjectedSkill;
}

/** The characters the injected skills' SKILL.md bodies may take in one turn, all skills together. */
export const CHAT_SKILLS_CONTENT_BUDGET_CHARS = 64_000;

/** A set of pins as every write stores it: each id once, sorted. */
export const normalizePins = (pins: readonly string[]): string[] => [...new Set(pins)].sort();

/** Named as the `chat_sessions` columns, so a session row is a selection. */
export interface ChatSkillSelection {
  /** The model finds the other skills of the turn's spaces; off, the turn holds no `skills:*`. */
  skillDiscovery: boolean;
  pinnedSkills: string[];
}

/** Changes accepted by the session skills PATCH. A single-pin change is applied to the current row. */
export interface SkillSettingsPatch {
  pins?: string[];
  pin?: { id: string; pinned: boolean };
  skill_discovery?: boolean;
}

export type { ChatSkillStatus };

/** A pin as the session DTOs carry it (`pins`): `null` status and `chars` until a claiming turn evaluates it. */
export interface PinnedSkill {
  id: string;
  status: ChatSkillStatus | null;
  /** Its SKILL.md length, counted against {@link CHAT_SKILLS_CONTENT_BUDGET_CHARS}, when last read. */
  chars: number | null;
}

export const DEFAULT_SKILL_SELECTION: ChatSkillSelection = {
  skillDiscovery: true,
  pinnedSkills: [],
};

interface ResolvedChatSkills {
  injected: SkillContent[];
  /** Why a skill is left out, by its id. */
  notices: { id: string; text: string }[];
  skillStatus: Record<string, ChatSkillStatusEntry>;
}

/**
 * The assistant's `own` skills to inject, then the pins, in stored order, then the skills the
 * history cites, out of one budget; `contents` maps each listed skill to its read (`null`:
 * unreadable). Only the pins get a verdict.
 */
export function resolveChatSkills(
  selection: ChatSkillSelection,
  contents: ReadonlyMap<string, SkillContent | null>,
  { own = [], cited = [] }: { own?: readonly string[]; cited?: readonly string[] } = {},
): ResolvedChatSkills {
  const resolved: ResolvedChatSkills = { injected: [], notices: [], skillStatus: {} };
  let left = CHAT_SKILLS_CONTENT_BUDGET_CHARS;
  const tooLong = (length: number) =>
    `(${length} characters; the injected skills share ${CHAT_SKILLS_CONTENT_BUDGET_CHARS}, ${left} left).`;
  const pinned = new Set(selection.pinnedSkills);
  const owned = new Set(own);
  // Each is the user's act, so the model is told when one is left out.
  for (const id of new Set([...own, ...selection.pinnedSkills, ...cited])) {
    const pin = pinned.has(id);
    const lead = `The skill \`${id}\` ${owned.has(id) ? "is one of yours but" : pin ? "is pinned to this conversation but" : "named in this conversation"}`;
    const leftOut = (why: string) => resolved.notices.push({ id, text: `${lead} ${why}` });
    const verdict = (entry: ChatSkillStatusEntry) => {
      if (pin) resolved.skillStatus[id] = entry;
    };
    const skill = contents.get(id);
    if (skill === null) {
      verdict({ status: "unreadable", chars: null });
      leftOut("could not be read.");
    } else if (!skill) {
      verdict({ status: "unavailable", chars: null });
      leftOut(
        "is not available here — it may have been removed, deactivated, or be out of your reach.",
      );
    } else if (skill.content.length > left) {
      verdict({ status: "over_budget", chars: skill.content.length });
      leftOut(`does not fit ${tooLong(skill.content.length)}`);
    } else {
      verdict({ status: "injected", chars: skill.content.length });
      left -= skill.content.length;
      resolved.injected.push(skill);
    }
  }
  return resolved;
}

/**
 * What `resources/read` may serve this turn without `skills:read`: exactly the
 * definitions injected, never a skill that only got a notice.
 */
export function injectedSkills(
  resolved: Pick<ResolvedChatSkills, "injected">,
): InjectedSkills["skills"] {
  return Object.fromEntries(resolved.injected.map(({ packageId, served }) => [packageId, served]));
}

// SPDX-License-Identifier: Apache-2.0

/** The skill a call read. Pure. */

import { parseSkillUri } from "@appstrate/core/skill-address";
import type { ToolPhase } from "./tool-result.ts";

const SKILL_DEFINITION = "SKILL.md";

/** The skill a read of its `SKILL.md` reads (`read_resource` or `read`); `null` for any other read. */
export function skillLoadOf(
  args: Record<string, unknown> | undefined,
): { packageId: string; name: string } | null {
  const uri = args?.uri;
  const address = typeof uri === "string" ? parseSkillUri(uri) : null;
  if (!address || address.path !== SKILL_DEFINITION) return null;
  return { packageId: address.packageId, name: address.name };
}

/** What a `SKILL.md` read did. */
export type SkillLoadState = "running" | "read" | "error";

export function skillLoadState(phase: ToolPhase): SkillLoadState {
  if (phase === "error") return "error";
  return phase === "success" ? "read" : "running";
}

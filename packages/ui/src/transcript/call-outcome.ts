// SPDX-License-Identifier: Apache-2.0

/** What the cards of a transcript read off a call. Pure. */

import { platformOwnName } from "@appstrate/core/integration";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { parseSkillUri } from "@appstrate/core/skill-address";
import { packageTypeEnum, type PackageType } from "@appstrate/core/validation";
import { unwrapToolResult, type ToolPhase } from "./tool-result.ts";
import type { ToolCallItem } from "./transcript-rows.ts";

/** A call's phase as a card reads it: interrupted is a failure. */
export function callPhase(item: ToolCallItem): ToolPhase {
  switch (item.state) {
    case "running":
      return "running";
    case "success":
    case "handed_over":
      return "success";
    default:
      return "error";
  }
}

/**
 * The space the call acted in, as its response says it (`acted_space_ids`, the last being the
 * target): read from the call, never from what holds it, whose space can change afterwards.
 * `undefined` while it runs, and for a call that acts in no space.
 */
export function callSpaceOf(item: Pick<ToolCallItem, "response">): string | undefined {
  const acted = item.response?.acted_space_ids;
  return acted?.[acted.length - 1];
}

export interface CreatedPackage {
  kind: "package";
  type: PackageType;
  packageId: string;
}

export interface ReadSkill {
  kind: "skill";
  packageId: string;
  name: string;
}

export interface MemoryWrite {
  kind: "memory";
  id: number;
  key: string | null;
  action: "written" | "changed" | "deleted";
  /** Its words: none for a structured value, which its key names, nor for a deletion. */
  text: string | null;
}

/** What a call keeps in view, wherever its transcript is; `null` for any other call. */
export function keptByCall(item: ToolCallItem): CreatedPackage | ReadSkill | MemoryWrite | null {
  const args = asRecordOrNull(item.arguments);
  const response = item.response?.response;
  switch (platformOwnName(item.name)) {
    case "invoke_operation":
    case "import_package_file":
      return callPhase(item) === "success"
        ? createdPackage(args, unwrapToolResult(response))
        : null;
    case "read":
    case "read_resource": {
      const skill = typeof args?.uri === "string" ? parseSkillUri(args.uri) : null;
      return skill?.path === "SKILL.md"
        ? { kind: "skill", packageId: skill.packageId, name: skill.name }
        : null;
    }
    case "note":
    case "edit_note":
    case "pin":
      return writtenMemory(args, asRecordOrNull(response)?.memory);
    default:
      return null;
  }
}

/** The create operation of each package type, as the MCP catalog names it. */
const CREATE_OPERATIONS: Readonly<Record<string, PackageType>> = {
  createAgent: "agent",
  createSkill: "skill",
  createIntegrationPackage: "integration",
};

/** A create operation's body names the package by `id`; a bundle import, its root and the root's type. */
function createdPackage(
  args: Record<string, unknown> | null,
  unwrapped: unknown,
): CreatedPackage | null {
  const result = asRecordOrNull(unwrapped);
  const operation = args?.operation_id;
  const [packageId, type] =
    typeof operation === "string"
      ? [asRecordOrNull(result?.body)?.id, CREATE_OPERATIONS[operation]]
      : [result?.root_package_id, packageTypeEnum.safeParse(result?.root_type).data];
  return typeof packageId === "string" && packageId && type
    ? { kind: "package", type, packageId }
    : null;
}

/** `content` when it is words: a structured value, which a model also sends as JSON text, has none. */
function wordsOf(content: unknown): string | null {
  if (typeof content !== "string") return null;
  try {
    return typeof JSON.parse(content) === "object" ? null : content;
  } catch {
    return content;
  }
}

/** The write as the response says it (`said`), with the words the call sent. */
function writtenMemory(args: Record<string, unknown> | null, said: unknown): MemoryWrite | null {
  const { id, key, action } = asRecordOrNull(said) ?? {};
  if (typeof id !== "number") return null;
  if (action !== "written" && action !== "changed" && action !== "deleted") return null;
  return {
    kind: "memory",
    id,
    key: typeof key === "string" ? key : null,
    action,
    text: action === "deleted" ? null : wordsOf(args?.content),
  };
}

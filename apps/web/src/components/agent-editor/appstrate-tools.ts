// SPDX-License-Identifier: Apache-2.0

import { isAppstrateToolName } from "@appstrate/core/integration";
import type { ToolCatalogEntry } from "../../lib/integration-tool-policy";
import type { PackageTool } from "../package-detail/package-tool-catalog";

/** The tool of `@appstrate/platform` that a run serves only to an assistant. */
const ASSISTANT_TOOL = "propose_settings";

/**
 * What a tool of `@appstrate/platform` is to one agent, where the space offers it: a run gives those
 * that act in Appstrate only to an agent of the reader's own personal space, and one tool only to
 * their assistant.
 */
export function platformToolForAgent(
  tool: Pick<ToolCatalogEntry, "name" | "status">,
  agent: { inOwnSpace: boolean; isAssistant: boolean },
): Pick<PackageTool, "status" | "actsForReader"> {
  if (tool.status !== "available") return { status: tool.status };
  if (tool.name === ASSISTANT_TOOL && !agent.isAssistant) return { status: "assistant_only" };
  if (!isAppstrateToolName(tool.name)) return { status: tool.status };
  return agent.inOwnSpace
    ? { status: tool.status, actsForReader: true }
    : { status: "personal_space_only" };
}

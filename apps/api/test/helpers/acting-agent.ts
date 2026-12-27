// SPDX-License-Identifier: Apache-2.0

/** Agents that hold Appstrate's own tools, and the scripted model that plays their runs. */

import { beforeEach } from "bun:test";
import { APPSTRATE_TOOL_NAMES, PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import type { CompletionAnswer } from "../../../../e2e/helpers/completion-stream.ts";
import { setDefaultModel } from "../../src/services/org-models.ts";
import { activatePackage } from "../../src/services/space-packages.ts";
import { createTestContext, memberContext, type TestContext } from "./auth.ts";
import { truncateAll } from "./db.ts";
import type { mcpRpc } from "./mcp.ts";
import { ensurePersonalSpaceFor } from "./personal-space.ts";
import { installRuntimeBoundSystemPackages } from "./runtime-bound-system-packages.ts";
import { scriptedRuns, scriptModel, seedScriptedModel } from "./scripted-model.ts";
import { seedAgent, seedPublishedVersion } from "./seed.ts";

interface ActingSuite {
  owner: TestContext;
  /** An administrator of the organization, whose personal space holds the agents. */
  person: TestContext;
  personal: string;
  team: string;
}

/** Registers the hooks of a suite; what it returns is made anew before each test. */
export function actingSuite(): ActingSuite {
  const suite = {} as ActingSuite;
  let restoreSystemPackages: () => void;
  scriptedRuns(() => restoreSystemPackages());
  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    const owner = await createTestContext({ orgSlug: "acting" });
    await setDefaultModel(owner.orgId, await seedScriptedModel(owner.orgId));
    const person = await memberContext(owner, "admin");
    const { id: personal } = await ensurePersonalSpaceFor(owner.orgId, person.user.id);
    Object.assign(suite, { owner, person, personal, team: owner.defaultSpaceId });
  });
  return suite;
}

export interface Turn {
  body: string;
  /** The tools offered, without the platform's prefix. */
  offered: string[];
  /** The text of each tool result so far, in order. */
  results: string[];
  signal: AbortSignal;
}
type Script = Array<(turn: Turn) => CompletionAnswer | Promise<CompletionAnswer>>;

/**
 * Plays each script to the runs whose prompt holds its key, its last answer repeated; returns the
 * turns each one was asked.
 */
export function serveScripts(scripts: Record<string, Script>): Record<string, Turn[]> {
  const turns: Record<string, Turn[]> = {};
  scriptModel(async (body, signal) => {
    const { messages, tools = [] } = JSON.parse(body) as {
      messages: { role: string; content: unknown }[];
      tools?: { function: { name: string } }[];
    };
    // Its prompt opens the exchange: what it launches is only named later in it.
    const opening = JSON.stringify(messages.slice(0, 2));
    const who = Object.keys(scripts).find((key) => opening.includes(key));
    if (!who) throw new Error(`No script answers: ${opening.slice(-400)}`);
    const turn: Turn = {
      body,
      signal,
      offered: tools.map((tool) => tool.function.name.split("__").at(-1)!),
      results: messages
        .filter((message) => message.role === "tool")
        .map(({ content }) =>
          typeof content === "string"
            ? content
            : (content as { text?: string }[]).map((part) => part.text ?? "").join(""),
        ),
    };
    const played = (turns[who] ??= []).push(turn);
    const script = scripts[who]!;
    return script[Math.min(played, script.length) - 1]!(turn);
  });
  return turns;
}

/** The agent `id`, whose prompt says `You are <name>.`, published and active in its home space. */
export async function seedActingAgent(agent: {
  id: string;
  orgId: string;
  homeSpaceId: string;
  createdBy: string;
  /** `null`: none is named, which leaves the default selection. */
  tools?: readonly string[] | "*" | null;
  /** What its manifest declares besides. */
  manifest?: Record<string, unknown>;
}): Promise<string> {
  const { tools = ["log", ...APPSTRATE_TOOL_NAMES], manifest, id, ...owned } = agent;
  await seedAgent({
    id,
    ...owned,
    draftContent: `You are ${id.split("/")[1]}.`,
    draftManifest: {
      name: id,
      version: "1.0.0",
      type: "agent",
      dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "^1.0.0" } },
      ...(tools && { integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools } } }),
      ...manifest,
    },
  });
  await seedPublishedVersion(id, "1.0.0");
  await activatePackage({ orgId: agent.orgId, spaceId: agent.homeSpaceId }, id);
  return id;
}

/** Launches `agentId` by `start_run` on the MCP endpoint, without waiting; returns the run's id. */
export async function launchByMcp(
  rpc: ReturnType<typeof mcpRpc>,
  headers: Record<string, string>,
  agentId: string,
  spaceId: string,
): Promise<string> {
  const [scope, name] = agentId.split("/");
  const { envelope } = await rpc(headers, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "start_run",
      arguments: { kind: "agent", scope, name, wait: 0, space_id: spaceId },
    },
  });
  return (envelope.result!.structuredContent as { id: string }).id;
}

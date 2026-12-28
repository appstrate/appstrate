// SPDX-License-Identifier: Apache-2.0

/**
 * Appstrate's own tools ({@link APPSTRATE_TOOL_NAMES}) of a run that holds them
 * (`runs.platform_ceiling`): a client of this instance's MCP endpoint, served in process under a
 * bearer of the run's (`lib/run-bearer.ts`), so each call is judged on what the person may do then.
 * The endpoint is a module's: one that is absent, or whose listing fails, leaves the run without
 * them.
 */

import { touchLaunchingSessionSpaces } from "@appstrate/db/conversation-spaces";
import type { RunPlatformCeiling } from "@appstrate/db/schema";
import { isAppstrateToolName } from "@appstrate/core/integration";
import { disclosedSpaces } from "@appstrate/core/mcp-spaces";
import type { IntegrationSpawnSpec, UnavailableToolReason } from "@appstrate/core/sidecar-types";
import type { AppstrateMcpClient, CallToolResult, Tool } from "@appstrate/mcp-transport";
import { untilAborted, type ToolSource } from "@appstrate/runner-pi";
import { openRunBearer } from "../../../lib/run-bearer.ts";
import { requireAttributableRun } from "../../state/runs.ts";
import {
  appstrateMcpAccess,
  callAppstrateTool,
  connectAppstrateMcp,
  type AppstrateCallOptions,
} from "./appstrate-client.ts";
import { exposeSpecTools, upstreamTool } from "./exposure.ts";

/** An open access to the platform's MCP server. */
export interface AppstrateConnection {
  /** Every tool the server lists to the run. */
  tools: readonly Tool[];
  /** What the server says of its tools, for the system prompt. */
  instructions?: string | undefined;
  /** Rejects once the run is over (`callAppstrateTool`). */
  requireInFlight(): Promise<unknown>;
  client(): Promise<AppstrateMcpClient>;
  /** What a call is sent with, its signal aside. */
  callOptions?(tool: Tool, toolCallId: string | undefined): Omit<AppstrateCallOptions, "signal">;
  /** Told what the server answered to a call, before the model reads it. */
  received(tool: Tool, args: Record<string, unknown>, result: CallToolResult): Promise<void> | void;
  close(): Promise<void>;
}

const RUNTIMES_TOOL = "get_runtime_capabilities";

/**
 * The tools of the platform's server among the names an agent selects. The one that lists the
 * runtimes a local integration may use is selected by none: it goes with the import of a package.
 */
export function appstrateToolsOf(selected: readonly string[]): string[] {
  const names = selected.filter(isAppstrateToolName);
  return names.includes("import_package_file") ? [...names, RUNTIMES_TOOL] : names;
}

/** The access of a run, under a bearer valid until `close`. Rejects with nothing left open. */
export async function openRunConnection(input: {
  run: { id: string; orgId: string; spaceId: string; userId: string };
  asksQuestions: boolean;
  ceiling: RunPlatformCeiling;
  signal: AbortSignal;
  connectDeadlineMs: number;
}): Promise<AppstrateConnection> {
  const { run, ceiling, asksQuestions } = input;
  const opening = AbortSignal.any([input.signal, AbortSignal.timeout(input.connectDeadlineMs)]);
  const bearer = await openRunBearer({ ...run, run: { id: run.id, ceiling, asksQuestions } });
  let client: AppstrateMcpClient | undefined;
  const close = async () => {
    bearer.close();
    await client?.close().catch(() => {});
  };
  let tools: Tool[];
  try {
    const access = appstrateMcpAccess(run.orgId, bearer.authorization);
    client = await connectAppstrateMcp(access, opening);
    ({ tools } = await untilAborted(client.listTools({ signal: opening }), opening));
  } catch (err) {
    await close();
    throw err;
  }
  const mcp = client;
  return {
    tools,
    instructions: mcp.getInstructions(),
    requireInFlight: () =>
      requireAttributableRun({ orgId: run.orgId, runId: run.id, spaceId: run.spaceId }),
    client: async () => mcp,
    close,
    // The spaces a call acts in are recorded before the act (`beforeMcpSpaceAct`); the ones a
    // result alone tells it read, here.
    received: async (tool, args, result) => {
      const disclosed = disclosedSpaces(tool, args, result);
      if (ceiling.chatSessionId && Array.isArray(disclosed)) {
        await touchLaunchingSessionSpaces(run.orgId, ceiling.chatSessionId, disclosed);
      }
    },
  };
}

export interface AppstrateToolSource {
  source: ToolSource;
  /** The selected tools the person's rights, or the space, leave out. */
  unavailable: { name: string; reason: UnavailableToolReason }[];
}

/** The tools of `connection` as a source of the run's loop. */
export function appstrateToolSource(input: {
  /** `@appstrate/platform`'s spec, its allowlist narrowed by {@link appstrateToolsOf}. */
  spec: IntegrationSpawnSpec;
  runId: string;
  connection: AppstrateConnection;
  signal: AbortSignal;
  /** Shapes a result for the run's model, called under the server's own name of the tool. */
  finishResult: NonNullable<ToolSource["finishResult"]>;
}): AppstrateToolSource {
  const { spec, connection } = input;
  const loop = { ...connection, runId: input.runId, signal: input.signal };
  const listed = new Map(connection.tools.map((tool) => [tool.name, tool]));
  const exposure = exposeSpecTools(spec, [...listed.values()].map(upstreamTool), {
    from: "platform",
  });
  const servedName = (exposedName: string) => exposure.upstreamNames.get(exposedName) ?? "";

  return {
    unavailable: exposure.unavailable.filter(({ name }) => name !== RUNTIMES_TOOL),
    source: {
      integrationId: spec.integrationId,
      required: false,
      announced: exposure.definitions,
      ready: Promise.resolve(exposure.definitions),
      finishResult: (result, call) =>
        input.finishResult(result, { ...call, toolName: servedName(call.toolName) }),
      call: async (exposedName, args, signal, toolCallId) => {
        const tool = listed.get(servedName(exposedName));
        if (!tool) throw new Error(`Tool '${exposedName}' is not served by this run`);
        const call = { name: tool.name, arguments: args };
        const received = await callAppstrateTool(loop, call, toolCallId, {
          ...connection.callOptions?.(tool, toolCallId),
          signal,
        });
        await connection.received(tool, args, received);
        return received;
      },
    },
  };
}

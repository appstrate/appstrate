// SPDX-License-Identifier: Apache-2.0

/**
 * Appstrate's own tools ({@link APPSTRATE_TOOL_NAMES}) of a run that holds them
 * (`runs.platform_ceiling`): a client of this instance's MCP endpoint, served in process under the
 * run's bearer (`lib/run-bearer.ts`), so each call is judged on what the person may do then. The
 * endpoint is a module's: one that is absent, or whose listing fails, leaves the run without them.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { touchLaunchingSessionSpaces } from "@appstrate/db/conversation-spaces";
import type { RunPlatformCeiling } from "@appstrate/db/schema";
import { isAppstrateToolName } from "@appstrate/core/integration";
import { disclosedSpaces } from "@appstrate/core/mcp-spaces";
import type { IntegrationSpawnSpec, UnavailableToolReason } from "@appstrate/core/sidecar-types";
import { createMcpHttpClient, type AppstrateMcpClient, type Tool } from "@appstrate/mcp-transport";
import { untilAborted, type ToolSource } from "@appstrate/runner-pi";
import { getMcpOrgResourceUri } from "../../../lib/audiences.ts";
import { openRunBearer } from "../../../lib/run-bearer.ts";
import { inProcessMcpFetch } from "../../credential-proxy/own-mcp-endpoint.ts";
import { requireAttributableRun } from "../../state/runs.ts";
import { exposeSpecTools, upstreamTool } from "./exposure.ts";

/** The model's tool call a request is made for: the origin of a run it launches. */
const callOfRequest = new AsyncLocalStorage<string | undefined>();

interface AppstrateRun {
  id: string;
  orgId: string;
  spaceId: string;
  userId: string;
}

export interface AppstrateToolSource {
  source: ToolSource;
  /** What the server says of its tools, for the system prompt. */
  instructions: string | undefined;
  /** The selected tools the person's rights, or the space, leave out. */
  unavailable: { name: string; reason: UnavailableToolReason }[];
  close(): Promise<void>;
}

/** Opens the source: its tools listed, its bearer valid until `close`. Rejects with nothing left open. */
export async function openAppstrateToolSource(input: {
  /** `@appstrate/platform`'s spec, its allowlist narrowed to the Appstrate tools it selects. */
  spec: IntegrationSpawnSpec;
  run: AppstrateRun;
  ceiling: RunPlatformCeiling;
  signal: AbortSignal;
  connectDeadlineMs: number;
  /** Shapes a result for the run's model, called under the server's own name of the tool. */
  finishResult: NonNullable<ToolSource["finishResult"]>;
}): Promise<AppstrateToolSource> {
  const { spec, run, ceiling } = input;
  const opening = AbortSignal.any([input.signal, AbortSignal.timeout(input.connectDeadlineMs)]);
  const bearer = await openRunBearer({ run: { id: run.id, ceiling }, ...run });
  let client: AppstrateMcpClient | undefined;
  const close = async () => {
    bearer.close();
    await client?.close().catch(() => {});
  };
  let listed: Tool[];
  try {
    const href = new URL(getMcpOrgResourceUri(run.orgId)).href;
    client = await createMcpHttpClient(href, {
      clientInfo: { name: "appstrate-run", version: "1.0" },
      era: "modern",
      extraHeaders: { Authorization: bearer.authorization },
      signal: opening,
      fetch: ((request: Parameters<typeof fetch>[0], init?: RequestInit) =>
        inProcessMcpFetch(href, { runId: run.id, toolCallId: callOfRequest.getStore() ?? null })(
          request,
          init,
        )) as typeof fetch,
    });
    ({ tools: listed } = await untilAborted(client.listTools({ signal: opening }), opening));
  } catch (err) {
    await close();
    throw err;
  }
  const mcp = client;
  const served = new Map(
    listed.filter((tool) => isAppstrateToolName(tool.name)).map((tool) => [tool.name, tool]),
  );
  const exposure = exposeSpecTools(spec, [...served.values()].map(upstreamTool), {
    from: "platform",
  });
  const servedName = (exposedName: string) => exposure.upstreamNames.get(exposedName) ?? "";

  return {
    instructions: mcp.getInstructions(),
    unavailable: exposure.unavailable,
    close,
    source: {
      integrationId: spec.integrationId,
      required: false,
      announced: exposure.definitions,
      ready: Promise.resolve(exposure.definitions),
      finishResult: (result, call) =>
        input.finishResult(result, { ...call, toolName: servedName(call.toolName) }),
      call: async (exposedName, args, callSignal, toolCallId) => {
        const tool = served.get(servedName(exposedName));
        if (!tool) throw new Error(`Tool '${exposedName}' is not served by this run`);
        const signal = callSignal ? AbortSignal.any([callSignal, input.signal]) : input.signal;
        // A run no longer in flight calls nothing, as on every run door.
        await requireAttributableRun({ orgId: run.orgId, runId: run.id, spaceId: run.spaceId });
        const received = await callOfRequest.run(toolCallId, () =>
          mcp.callTool(
            { name: tool.name, arguments: args },
            // Asking for progress keeps a long call from its idle timeout.
            { signal, onProgress: () => {} },
          ),
        );
        // The spaces a call acts in are recorded before the act (`beforeMcpSpaceAct`); the ones a
        // result alone tells it read, here, before the model reads it.
        const disclosed = disclosedSpaces(tool, args, received);
        if (ceiling.chatSessionId && Array.isArray(disclosed)) {
          await touchLaunchingSessionSpaces(run.orgId, ceiling.chatSessionId, disclosed);
        }
        return received;
      },
    },
  };
}

// SPDX-License-Identifier: Apache-2.0

/**
 * The tools of the integration bound to the runtime (`@appstrate/platform`), called in-process on
 * the run MCP server's handlers.
 * Their definitions are the platform's own, so the announced ones are the real ones.
 */

import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { AppstrateToolDefinition } from "@appstrate/mcp-transport";
import type { ToolSource, ToolSourceHostOptions } from "@appstrate/runner-pi";
import { memoryChangeOf } from "@appstrate/runner-pi/platform-result";
import { buildRunTools, TOOL_CALL_ID_META, type RunToolsRun } from "../../run-tools-mcp.ts";
import { requireAttributableRun } from "../../state/runs.ts";
import { exposeSpecTools, upstreamTool, type SpecExposure } from "./exposure.ts";

/** Calls `tool` for the hosted `run`, which must be in flight, as on every run door. */
export async function callRunTool(
  run: RunToolsRun,
  tool: AppstrateToolDefinition,
  args: Record<string, unknown>,
  call: { signal: AbortSignal; toolCallId?: string },
) {
  await requireAttributableRun({ orgId: run.orgId, runId: run.id, spaceId: run.spaceId });
  return tool.handler(args, {
    signal: call.signal,
    sendNotification: async () => {},
    ...(call.toolCallId ? { _meta: { [TOOL_CALL_ID_META]: call.toolCallId } } : {}),
  });
}

export function platformToolSource(input: {
  spec: IntegrationSpawnSpec;
  run: RunToolsRun;
  /** `RunToolsOptions.namedSpaces`. */
  namedSpaces: boolean;
  required: boolean;
  signal: AbortSignal;
  finishResult: ToolSourceHostOptions["finishResult"];
}): ToolSource & { exposure: SpecExposure } {
  const tools = new Map(
    buildRunTools(input.run, { hosted: true, namedSpaces: input.namedSpaces }).map((t) => [
      t.descriptor.name,
      t,
    ]),
  );
  const exposure = exposeSpecTools(
    input.spec,
    [...tools.values()].map((t) => upstreamTool(t.descriptor)),
    { from: "server" },
  );
  return {
    integrationId: input.spec.integrationId,
    required: input.required,
    announced: exposure.definitions,
    ready: Promise.resolve(exposure.definitions),
    exposure,
    finishResult: async (result, call) => ({
      ...(await input.finishResult(result, call)),
      ...memoryChangeOf(result),
    }),
    call: async (name, args, signal, toolCallId) => {
      const tool = tools.get(exposure.upstreamNames.get(name) ?? "");
      if (!tool) throw new Error(`Tool '${name}' is not served by this run`);
      return callRunTool(input.run, tool, args, {
        signal: signal ? AbortSignal.any([signal, input.signal]) : input.signal,
        ...(toolCallId ? { toolCallId } : {}),
      });
    },
  };
}

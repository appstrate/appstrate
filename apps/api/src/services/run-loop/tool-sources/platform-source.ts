// SPDX-License-Identifier: Apache-2.0

/**
 * The tools of the integration bound to the runtime (`@appstrate/platform`), called in-process on
 * the run MCP server's handlers.
 * Their definitions are the platform's own, so the announced ones are the real ones.
 */

import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { ToolSource, ToolSourceHostOptions } from "@appstrate/runner-pi";
import { memoryChangeOf } from "@appstrate/runner-pi/platform-result";
import { buildRunTools, TOOL_CALL_ID_META, type RunToolsRun } from "../../run-tools-mcp.ts";
import { requireAttributableRun } from "../../state/runs.ts";
import { exposeSpecTools, upstreamTool, type SpecExposure } from "./exposure.ts";

export function platformToolSource(input: {
  spec: IntegrationSpawnSpec;
  run: RunToolsRun;
  /** `RunToolsOptions.namedSpaces`. */
  namedSpaces: boolean;
  required: boolean;
  signal: AbortSignal;
  finishResult: ToolSourceHostOptions["finishResult"];
}): ToolSource & { exposure: SpecExposure } {
  const { spec, run } = input;
  const tools = new Map(
    buildRunTools(run, { hosted: true, namedSpaces: input.namedSpaces }).map((t) => [
      t.descriptor.name,
      t,
    ]),
  );
  const exposure = exposeSpecTools(
    spec,
    [...tools.values()].map((t) => upstreamTool(t.descriptor)),
    { from: "server" },
  );
  return {
    integrationId: spec.integrationId,
    required: input.required,
    announced: exposure.definitions,
    ready: Promise.resolve(exposure.definitions),
    finishResult: async (result, call) => ({
      ...(await input.finishResult(result, call)),
      ...memoryChangeOf(result),
    }),
    call: async (name, args, signal, toolCallId) => {
      const tool = tools.get(exposure.upstreamNames.get(name) ?? "");
      if (!tool) throw new Error(`Tool '${name}' is not served by this run`);
      // A run no longer in flight calls nothing, as on every run door.
      await requireAttributableRun({ orgId: run.orgId, runId: run.id, spaceId: run.spaceId });
      return tool.handler(args, {
        signal: signal ? AbortSignal.any([signal, input.signal]) : input.signal,
        sendNotification: async () => {},
        ...(toolCallId ? { _meta: { [TOOL_CALL_ID_META]: toolCallId } } : {}),
      });
    },
    exposure,
  };
}

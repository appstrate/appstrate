// SPDX-License-Identifier: Apache-2.0

/**
 * The tools of the integration bound to the runtime (`@appstrate/platform`), called in-process on
 * the run MCP server's handlers.
 * Their definitions are the platform's own, so the announced ones are the real ones.
 */

import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { ToolSource } from "@appstrate/runner-pi";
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
    call: async (name, args, signal, toolCallId) => {
      const tool = tools.get(exposure.upstreamNames.get(name) ?? "");
      if (!tool) throw new Error(`Tool '${name}' is not served by this run`);
      // A run no longer in flight calls nothing, as on every run door.
      await requireAttributableRun({
        orgId: input.run.orgId,
        runId: input.run.id,
        spaceId: input.run.spaceId,
      });
      return tool.handler(args, {
        signal: signal ? AbortSignal.any([signal, input.signal]) : input.signal,
        sendNotification: async () => {},
        ...(toolCallId ? { _meta: { [TOOL_CALL_ID_META]: toolCallId } } : {}),
      });
    },
  };
}

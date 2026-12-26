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

/** Tools of `buildRunTools` as a source of the hosted `run`'s loop. */
export function runToolSource(
  input: Pick<ToolSource, "integrationId" | "announced" | "required"> &
    Pick<ToolSourceHostOptions, "finishResult"> & {
      run: RunToolsRun;
      /** The tool announced as `name`. */
      toolOf: (name: string) => AppstrateToolDefinition | undefined;
      signal: AbortSignal;
    },
): ToolSource {
  const { integrationId, run, announced, required } = input;
  return {
    integrationId,
    required,
    announced,
    ready: Promise.resolve(announced),
    finishResult: async (result, call) => ({
      ...(await input.finishResult(result, call)),
      ...memoryChangeOf(result),
    }),
    call: async (name, args, signal, toolCallId) => {
      const tool = input.toolOf(name);
      if (!tool) throw new Error(`Tool '${name}' is not served by this run`);
      // A run no longer in flight calls nothing, as on every run door.
      await requireAttributableRun({ orgId: run.orgId, runId: run.id, spaceId: run.spaceId });
      return tool.handler(args, {
        signal: signal ? AbortSignal.any([signal, input.signal]) : input.signal,
        sendNotification: async () => {},
        ...(toolCallId ? { _meta: { [TOOL_CALL_ID_META]: toolCallId } } : {}),
      });
    },
  };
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
    ...runToolSource({
      ...input,
      integrationId: input.spec.integrationId,
      announced: exposure.definitions,
      toolOf: (name) => tools.get(exposure.upstreamNames.get(name) ?? ""),
    }),
    exposure,
  };
}

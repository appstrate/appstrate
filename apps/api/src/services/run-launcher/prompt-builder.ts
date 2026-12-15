// SPDX-License-Identifier: Apache-2.0

/**
 * Appstrate platform system prompt — thin shim over the runtime's
 * `buildPlatformPromptInputs` + `renderPlatformPrompt`. Every section is
 * derived in the runtime from the parsed Bundle (see `renderPlatformPrompt`);
 * this function only adds the overrides that are platform-specific:
 *
 *   - `platformName`: `"Appstrate"`
 *   - `uploads`: DB-stored files with platform-sanitised paths
 *   - `availableIntegrationIds`: the integrations actually spawned for this
 *     run, which narrow the root manifest's declared integrations
 *
 * Every other field flows straight from the bundle — the same code
 * path used by the `appstrate run` CLI. Outbound API access is surfaced
 * via integration MCP tools (`{ns}__api_call`); the prompt only lists
 * each integration and where its INTEGRATION.md sits in the workspace.
 *
 * A run whose sandbox gives it a workspace is also told the facts of that sandbox's machine, each
 * from its source ({@link sandboxMachine}); a run without one is told none.
 *
 * Run history and archive memories are NOT rendered in the prompt: an agent
 * that declares `@appstrate/platform` reads them through its `run_history`
 * and `recall_memory` tools, whose descriptions self-document the capability.
 */

import type { AppstrateRunPlan } from "./types.ts";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import {
  buildPlatformPromptInputs,
  renderPlatformPrompt,
  UNAVAILABLE_INTEGRATION_REASONS,
  type PromptViewUpload,
} from "@appstrate/afps-runtime/bundle";
import { providesWorkspace } from "@appstrate/core/integration";
import { getEnv } from "@appstrate/env";
import { inputFilePath } from "@appstrate/runner-pi";
import type { DroppedIntegration } from "../integration-spawn-resolver.ts";
import {
  sandboxBackendAppliesWorkspaceTmpfsCap,
  sandboxBackendResources,
} from "../orchestrator/sandbox-backends.ts";
import { bundleManifestOf, sandboxResources } from "../run-loop/sandbox-session.ts";

/** A run whose documents are read by URI with `readTool`, its files listed by URI. */
interface NoSandboxPrompt {
  readTool: string;
  uploads: PromptViewUpload[];
}

/** A run whose skills, docs and files sit in its sandbox's workspace, read with this tool. */
interface SandboxPrompt {
  sandboxReadTool: string;
}

export function buildPlatformSystemPrompt(
  context: ExecutionContext,
  plan: AppstrateRunPlan,
  reading: NoSandboxPrompt | SandboxPrompt,
): string {
  const noSandbox = "readTool" in reading ? reading : null;
  // Where `placeRunFiles` (`@appstrate/runner-pi`) writes each input file in the workspace.
  const uploads = noSandbox
    ? noSandbox.uploads
    : plan.files?.flatMap((f) => {
        const path = inputFilePath(f.workspaceName);
        return path
          ? [{ name: f.name, path: `./${path}`, size: f.size, ...(f.type ? { type: f.type } : {}) }]
          : [];
      });

  // Only the integrations spawned for this run: a declared one that is
  // inactive or unbound is not spawned, and a dropped one is listed under
  // `unavailableIntegrations` instead. One id per integration, however many
  // connections it binds.
  const spawnedIds = new Set(plan.integrations?.map((spec) => spec.integrationId));
  const unavailableIntegrations = unavailableIntegrationsOf(plan.droppedIntegrations ?? []);

  const inputs = buildPlatformPromptInputs(plan.bundle, context, {
    platformName: "Appstrate",
    timeoutSeconds: plan.timeout,
    // Deliverables convention: files the agent writes under
    // `./outputs/` are swept and published as durable run files at
    // finalize. Rendered as a platform-managed section BEFORE the raw prompt
    // (see renderPlatformPrompt) so the raw user prompt stays strictly last.
    deliverables: true,
    ...(uploads && uploads.length > 0 ? { uploads } : {}),
    availableIntegrationIds: spawnedIds,
    ...(noSandbox
      ? { noSandboxReadTool: noSandbox.readTool }
      : { sandboxReadTool: (reading as SandboxPrompt).sandboxReadTool, ...sandboxMachine(plan) }),
    ...(unavailableIntegrations.length > 0 ? { unavailableIntegrations } : {}),
  });

  // The agent's tools — the runner's (`output`, `publish_file`) and its
  // integrations' tools, `@appstrate/platform`'s included — are all
  // advertised to the model via MCP `tools/list`
  // (name + description + input schema), so the prompt does not list
  // them. The Communication contract (rendered above) is the only
  // tool-related instruction the model can't infer from `tools/list`, and
  // it stays. This keeps a single source of truth for each tool's
  // signature and avoids a stale/partial in-prompt list that would
  // contradict the live tool set.
  return renderPlatformPrompt(inputs);
}

/**
 * What the prompt states of the machine of a run's sandbox, which gives the run its workspace:
 *
 *   - the tools baked in the `pi` runtime image, when the workspace's runner runs in it;
 *   - the workspace's disk cap: `WORKSPACE_TMPFS_SIZE_MB` when the backend applies it, or the
 *     share of guest RAM its writable root takes when the backend sizes it by percent;
 *   - the compute allocation the sandbox is started with (`sandboxResources`) and how the backend
 *     applies it, when the run is sized; nothing otherwise;
 *   - the network ceiling the sandbox starts under (`plan.sandboxEgress`).
 *
 * A backend that declares none of it states none of it: a fact it does not apply is not told.
 */
function sandboxMachine(plan: AppstrateRunPlan) {
  const locals = (plan.integrations ?? []).filter((spec) => spec.sourceKind === "local");
  const runner = locals.find((spec) =>
    providesWorkspace(bundleManifestOf(plan.bundle, spec.integrationId)),
  );
  const capabilities = sandboxBackendResources();
  const sized = sandboxResources(plan, locals) !== null;
  return {
    runsInAgentImage: runner?.manifest.server?.type === "pi",
    workspaceTmpfsSizeMb: sandboxBackendAppliesWorkspaceTmpfsCap()
      ? getEnv().WORKSPACE_TMPFS_SIZE_MB
      : 0,
    ...(capabilities?.writableRootTmpfsPercent !== undefined
      ? { workspaceTmpfsSizePercent: capabilities.writableRootTmpfsPercent }
      : {}),
    ...(sized && capabilities
      ? { agentResources: { ...plan.resources.effective, semantics: capabilities.semantics } }
      : {}),
    ...(plan.sandboxEgress ? { sandboxEgress: plan.sandboxEgress } : {}),
  };
}

/** One entry per integration id, its causes joined (a set drops one entry per connection). */
function unavailableIntegrationsOf(
  dropped: readonly DroppedIntegration[],
): Array<{ id: string; reason: string }> {
  const reasons = new Map<string, Set<string>>();
  for (const entry of dropped) {
    // As the agent reads it; the raw reason stays in the run log.
    const text = UNAVAILABLE_INTEGRATION_REASONS[entry.reason];
    const reason = entry.connectionLabel ? `connection '${entry.connectionLabel}': ${text}` : text;
    reasons.set(entry.integrationId, (reasons.get(entry.integrationId) ?? new Set()).add(reason));
  }
  return [...reasons].map(([id, set]) => ({ id, reason: [...set].join("; ") }));
}

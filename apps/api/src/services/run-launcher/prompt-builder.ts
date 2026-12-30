// SPDX-License-Identifier: Apache-2.0

/**
 * Appstrate platform prompt (system prompt + task) — thin shim over the runtime's
 * `buildPlatformPromptInputs` + `renderPlatformPrompt`. Every section is
 * derived in the runtime from the parsed Bundle (see `renderPlatformPrompt`);
 * this function only adds the overrides that are platform-specific:
 *
 *   - `platformName`: `"Appstrate"`
 *   - `message` and `reportedHistory`: what the run records was said to the agent
 *   - `uploads`: DB-stored files with platform-sanitised paths
 *   - `availableIntegrationIds`: the integrations actually spawned for this
 *     run, which narrow the root manifest's declared integrations
 *
 * Every other field flows straight from the bundle — the same code
 * path used by the `appstrate run` CLI. Outbound API access is surfaced
 * via integration MCP tools (`{ns}__api_call`); the prompt only lists
 * each integration and the URI of its INTEGRATION.md.
 *
 * The files of the run's skills and its integration docs are read by URI with `read_resource`,
 * whatever its sandbox. A run whose sandbox gives it a workspace has its input files there and is
 * told the facts of that sandbox's machine, each from its source ({@link sandboxMachine}); a run
 * without one reads its input files by URI and is told no machine.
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
  type PlatformPrompt,
  type PlatformPromptOptions,
  type RunLauncher,
} from "@appstrate/afps-runtime/bundle";
import { applyOperationIndexPolicy } from "../../lib/operation-index.ts";
import { providesWorkspace } from "@appstrate/core/integration";
import { getEnv } from "@appstrate/env";
import { inputFilePath } from "@appstrate/runner-pi";
import { READ_RESOURCE_TOOL } from "@appstrate/runner-pi/read-resource-tool";
import type { DroppedIntegration } from "../integration-spawn-resolver.ts";
import { describeRunInputFile, listRunInputFiles } from "../run-loop/bundle-resources.ts";
import {
  sandboxBackendAppliesWorkspaceTmpfsCap,
  sandboxBackendResources,
} from "../orchestrator/sandbox-backends.ts";
import {
  bundleManifestOf,
  sandboxResources,
  specsProvideWorkspace,
} from "../run-loop/sandbox-session.ts";

export interface PlatformPromptFacts {
  launchedAt?: Date;
  /** Set for a run sharing another's workspace: where its own files are placed in it. */
  sharedRoot?: string;
  /** What launched it and receives its result. */
  launchedBy?: RunLauncher;
  /** It holds `start_run`. */
  launchesRuns?: boolean;
  /** It holds `ask_user`. */
  asksQuestions?: boolean;
  /** It holds Appstrate's own tools: what their server says of them. */
  appstrateManual?: PlatformPromptOptions["appstrateManual"];
  continues?: PlatformPromptOptions["continues"];
}

/** The two messages, and the agent's own prompt as the runner gives it back after a summary. */
interface BuiltPlatformPrompt extends PlatformPrompt {
  agentPrompt: string;
}

export function buildPlatformPrompt(
  context: ExecutionContext,
  plan: AppstrateRunPlan,
  {
    launchedAt,
    sharedRoot = "",
    launchesRuns = false,
    asksQuestions = false,
    appstrateManual,
    ...facts
  }: PlatformPromptFacts = {},
): BuiltPlatformPrompt {
  const launchedBy = plan.launchedBy ?? facts.launchedBy;
  const sandbox = specsProvideWorkspace(plan.bundle, localSpecs(plan));
  // Where `placeRunFiles` (`@appstrate/runner-pi`) writes each input file in the workspace.
  const uploads = sandbox
    ? plan.files?.flatMap((f) => {
        const path = inputFilePath(f.workspaceName, sharedRoot);
        return path
          ? [{ ...describeRunInputFile(f), path: `./${path}`, ...(f.type ? { type: f.type } : {}) }]
          : [];
      })
    : listRunInputFiles(plan.files ?? []);

  // Only the integrations spawned for this run: a declared one that is
  // inactive or unbound is not spawned, and a dropped one is listed under
  // `unavailableIntegrations` instead. One id per integration, however many
  // connections it binds.
  const spawnedIds = new Set(plan.integrations?.map((spec) => spec.integrationId));
  const unavailableIntegrations = unavailableIntegrationsOf(plan.droppedIntegrations ?? []);

  const inputs = buildPlatformPromptInputs(plan.bundle, context, {
    platformName: "Appstrate",
    timeoutSeconds: plan.timeout,
    // Deliverables convention: a platform-managed section of the system prompt.
    deliverables: true,
    resourceReadTool: READ_RESOURCE_TOOL,
    hostedWorkspace: sandbox ? "sandbox" : "none",
    ...(sandbox ? sandboxMachine(plan) : {}),
    ...(sandbox && sharedRoot ? { sharedWorkspaceRoot: sharedRoot } : {}),
    ...(launchedAt ? { launchedAt } : {}),
    ...(launchedBy ? { launchedBy } : {}),
    ...(launchesRuns ? { launchesRuns } : {}),
    ...(asksQuestions ? { asksQuestions } : {}),
    ...(appstrateManual
      ? {
          appstrateManual: {
            ...appstrateManual,
            instructions: applyOperationIndexPolicy(
              appstrateManual.instructions,
              plan.llmConfig.apiShape,
            ),
          },
        }
      : {}),
    ...(plan.clientTools ? { clientTools: plan.clientTools.map(({ name }) => name) } : {}),
    ...(facts.continues
      ? { continues: { ...facts.continues, leftOutFiles: plan.leftOutFiles ?? [] } }
      : {}),
    ...(uploads && uploads.length > 0 ? { uploads } : {}),
    ...(plan.message ? { message: plan.message.text } : {}),
    ...(plan.reportedHistory ? { reportedHistory: plan.reportedHistory } : {}),
    availableIntegrationIds: spawnedIds,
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
  return { ...renderPlatformPrompt(inputs), agentPrompt: inputs.template };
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
  const locals = localSpecs(plan);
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

/** The integrations of the run that start in its sandbox. */
export function localSpecs(plan: AppstrateRunPlan) {
  return (plan.integrations ?? []).filter((spec) => spec.sourceKind === "local");
}

/** One entry per integration id, its causes joined (a set drops one entry per connection). */
export function unavailableIntegrationsOf(
  dropped: readonly DroppedIntegration[],
): Array<{ id: string; reason: string }> {
  const reasons = new Map<string, Set<string>>();
  for (const entry of dropped) {
    // As the agent reads it; the raw reason stays in the run's `warning` step.
    const text = UNAVAILABLE_INTEGRATION_REASONS[entry.reason];
    const reason = entry.connectionLabel ? `connection '${entry.connectionLabel}': ${text}` : text;
    reasons.set(entry.integrationId, (reasons.get(entry.integrationId) ?? new Set()).add(reason));
  }
  return [...reasons].map(([id, set]) => ({ id, reason: [...set].join("; ") }));
}

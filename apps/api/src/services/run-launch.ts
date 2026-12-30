// SPDX-License-Identifier: Apache-2.0

/**
 * The one launch of a run this platform hosts for a caller: a request or a parent run, a saved agent
 * or an inline run. A door judges its own rights and gets a {@link RunDefinition}; what comes after
 * is {@link launchRun}. A schedule's fire has no caller to refuse (`scheduler.ts`) and a remote run
 * is hosted elsewhere (`run-creation.ts`): neither comes here.
 */

import { asJSONSchemaObject } from "@appstrate/core/form";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { prefixedId } from "@appstrate/db/ids";
import type { ResolutionFieldError } from "../lib/errors.ts";
import { assertConnectionOverridesAllowed } from "../lib/launch-schemas.ts";
import type { LoadedPackage } from "../types/index.ts";
import { versionRefOf } from "./agent-version-resolver.ts";
import type { ContextAuditInput } from "./audit.ts";
import { runInlinePreflight } from "./inline-run-preflight.ts";
import {
  assertContextFilesFieldAvailable,
  assertPromptFilesCoveredByInput,
  injectContextFiles,
  normalizeContextFileUris,
} from "./inline-run.ts";
import {
  deleteOrphanShadowPackage,
  insertShadowPackage,
  isInlineShadowPackageId,
} from "./inline-shadow-package.ts";
import { toLaunchOverrides } from "./integration-connection-resolver.ts";
import type { IntegrationManifestCache } from "./integration-service.ts";
import { assertRunCapacityReady } from "./orchestrator/agent-runtime-readiness.ts";
import { getPackageSettingsInForce } from "./package-settings.ts";
import type { RunInputCaller } from "./request-files.ts";
import {
  resolveRequest,
  type LaunchRequest,
  type RequestedAgent,
  type ResolvedRequest,
} from "./request-resolution.ts";
import { filesConsumedEvents } from "./run-input-files.ts";
import {
  prepareAndExecuteRun,
  resolveRunPreflight,
  type RunPipelineParams,
} from "./run-pipeline.ts";
import { deleteRunWorkspace } from "./run-workspace-storage.ts";
import { assertAssistantLaunch } from "./assistant/launch.ts";

/** What a launch runs, found and judged ready for its actor. */
export interface RunDefinition extends Pick<
  RunPipelineParams,
  | "modelIds"
  | "generationConfig"
  | "generationConfigOverride"
  | "runSize"
  | "overrideVersionLabel"
  | "dependencyOverrides"
  | "launchOverrides"
> {
  /** The saved agent at the version launched, or an inline run's own, stored at launch. */
  agent: LoadedPackage;
  /** Shared by the preflight and the pipeline: one read per integration, of one version. */
  manifestCache: IntegrationManifestCache;
  /** What its input resolves through, beside what the caller sends. */
  inputLayers: Omit<RequestedAgent, "agent">;
  warnings: ResolutionFieldError[];
}

/** What a launch body sets beside its input. */
export interface LaunchOptions {
  /** Per-run model override (wire field `modelId`). */
  modelIdOverride?: string;
  /** Per-run sampling/reasoning override. */
  generationConfigOverride?: ModelGenerationSettings;
  /** Per-integration connection picks, persisted on `runs.connection_overrides`. */
  connectionOverrides?: ConnectionOverrides;
  /**
   * Per-run dependency versions, `{ "@scope/skill": "draft" | "<semver|dist-tag>" }`, persisted on
   * `runs.dependency_overrides`. `"draft"` opts that dependency out of the published-only
   * resolution; any other value replaces the manifest's pin.
   */
  dependencyOverrides?: Record<string, string>;
}

/** What a preflight is told of a remote run, which is not launched here. */
type RemoteRunOnly = "remoteRunner" | "noServeWithoutConnection";

/** A saved agent with its settings in force, at the version `overrideVersionLabel` names. */
export async function savedAgentDefinition(
  params: Omit<
    Parameters<typeof resolveRunPreflight>[0],
    "versionRef" | "launchOverrides" | "dependencyOverrides" | "manifestCache" | RemoteRunOnly
  > & { overrideVersionLabel: string | undefined; options: LaunchOptions },
): Promise<RunDefinition> {
  const { overrideVersionLabel, options, ...preflight } = params;
  const { agent, orgId, spaceId } = preflight;
  assertConnectionOverridesAllowed(
    agent.manifest as unknown as Record<string, unknown>,
    options.connectionOverrides,
  );
  const settings = await getPackageSettingsInForce({ orgId, spaceId }, agent.id);
  const resolved = {
    dependencyOverrides: options.dependencyOverrides ?? null,
    launchOverrides: toLaunchOverrides(options.connectionOverrides, "run_override"),
    manifestCache: new Map() as IntegrationManifestCache,
  };
  return {
    agent,
    overrideVersionLabel,
    modelIds: [...(options.modelIdOverride ? [options.modelIdOverride] : []), ...settings.modelIds],
    generationConfig: settings.generationConfig,
    generationConfigOverride: options.generationConfigOverride,
    runSize: settings.runSize,
    inputLayers: { settings },
    ...resolved,
    warnings: await resolveRunPreflight({
      ...preflight,
      ...resolved,
      versionRef: versionRefOf(overrideVersionLabel),
    }),
  };
}

/** An inline run's definition, from the manifest and prompt of `body`, run under `settings`. */
export async function inlineDefinition(
  preflight: Omit<Parameters<typeof runInlinePreflight>[0], "mode" | RemoteRunOnly>,
  settings: Pick<
    RunDefinition,
    "modelIds" | "generationConfig" | "generationConfigOverride" | "runSize"
  >,
): Promise<RunDefinition> {
  const { body } = preflight;
  const { agent, launchOverrides, manifestCache, warnings } = await runInlinePreflight(preflight);
  assertContextFilesFieldAvailable(agent.manifest, body.input);
  const { manifest, inputPatch } = injectContextFiles(
    agent.manifest,
    normalizeContextFileUris(body.context_files),
  );
  return {
    ...settings,
    agent: { ...agent, manifest },
    dependencyOverrides: preflight.dependencyOverrides ?? null,
    launchOverrides,
    manifestCache,
    inputLayers: { injected: inputPatch },
    warnings,
  };
}

/** Who launches, and what the run records of it. */
export interface RunLaunchDoor extends Pick<
  RunPipelineParams,
  | "payerUserId"
  | "apiKeyId"
  | "launchOrigin"
  | "launchedFrom"
  | "launcherScope"
  | "runTree"
  | "traceparent"
  | "runnerName"
  | "runnerKind"
> {
  caller: RunInputCaller;
  /** Records the launch under the caller's name. */
  audit(events: ContextAuditInput[]): Promise<void>;
  /** Once it aborts, no run is created. */
  signal?: AbortSignal;
}

/** What the caller asks of this run alone. */
type RunRequest = LaunchRequest &
  Pick<RunPipelineParams, "launchedBy" | "clientTools" | "loopLimits" | "conversation">;

/** Resolves once the run's row exists and its loop is dispatched; a refusal leaves nothing behind. */
export async function launchRun(
  door: RunLaunchDoor,
  definition: RunDefinition,
  request: RunRequest,
): Promise<{ runId: string; packageId: string; warnings: ResolutionFieldError[] }> {
  // Before the request's files and the inline package: refused while run capacity is starting.
  assertRunCapacityReady();
  const { caller, audit, signal, ...recorded } = door;
  const { orgId, spaceId, actor } = caller;
  const { inputLayers, warnings, ...launched } = definition;
  const { agent } = launched;
  const { launchedBy, clientTools, loopLimits, conversation, ...asked } = request;
  const inline = isInlineShadowPackageId(agent.id);
  if (!inline) await assertAssistantLaunch(agent.id, actor, door.launchedFrom);
  const inputSchema = agent.manifest.input?.schema;

  // Minted before the request is resolved: its files stream straight into the run's storage.
  const runId = prefixedId("run");
  let resolved: ResolvedRequest;
  let runWarnings: ResolutionFieldError[];
  try {
    resolved = await resolveRequest(caller, asked, runId, { agent, ...inputLayers });
    signal?.throwIfAborted();
    const consumedFileIds = resolved.consumedFiles?.map((file) => file.id);
    const givenBackFileIds = resolved.givenBackFiles?.map((file) => file.id);
    if (inline) {
      const schema = inputSchema && asJSONSchemaObject(inputSchema);
      assertPromptFilesCoveredByInput(agent.prompt, resolved.input, schema, [
        ...(consumedFileIds ?? []),
        ...(givenBackFileIds ?? []),
      ]);
      const createdBy = actor.type === "user" ? actor.id : null;
      await insertShadowPackage({ orgId, createdBy, agent });
    }
    runWarnings = await prepareAndExecuteRun({
      ...recorded,
      ...launched,
      launchedBy,
      clientTools,
      loopLimits,
      conversation,
      runId,
      orgId,
      spaceId,
      actor,
      message: resolved.message,
      messageAuthored: resolved.messageAuthored,
      reportedHistory: resolved.reportedHistory,
      input: resolved.input ?? null,
      authoredFields: resolved.authoredFields,
      files: resolved.uploadedFiles,
      pendingFiles: resolved.pendingFiles,
      consumedFileIds,
      givenBackFileIds,
      leftOutFiles: resolved.leftOutFiles,
      continuation: resolved.continuation,
      answer: resolved.answer,
      openingEntries: resolved.openingEntries,
    });
  } catch (err) {
    await deleteRunWorkspace(runId);
    if (inline) await deleteOrphanShadowPackage(agent.id);
    throw err;
  }

  // From here the run owns its files: no failure takes them back.
  await audit([
    {
      action: "run.triggered",
      resourceType: "run",
      resourceId: runId,
      after: {
        packageId: agent.id,
        versionLabel: launched.overrideVersionLabel ?? null,
        origin: inline ? "inline" : "platform",
        ...(door.runTree ? { parentRunId: door.runTree.origin.runId } : {}),
      },
    },
    ...filesConsumedEvents(runId, resolved),
  ]);
  return { runId, packageId: agent.id, warnings: [...warnings, ...runWarnings] };
}

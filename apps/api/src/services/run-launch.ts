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
import { invalidRequest, type ResolutionFieldError } from "../lib/errors.ts";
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
import {
  resolveRunInput,
  type ParsedInput,
  type RunInputCaller,
  type RunInputOptions,
} from "./input-parser.ts";
import { toLaunchOverrides } from "./integration-connection-resolver.ts";
import type { IntegrationManifestCache } from "./integration-service.ts";
import { assertRunCapacityReady } from "./orchestrator/agent-runtime-readiness.ts";
import { getPackageSettingsInForce } from "./package-settings.ts";
import type { RunContinuation } from "./run-continuation.ts";
import { filesConsumedEvents } from "./run-input-files.ts";
import {
  prepareAndExecuteRun,
  resolveRunPreflight,
  type RunPipelineParams,
} from "./run-pipeline.ts";
import { answerEntry, questionOf } from "./run-question.ts";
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
  inputOptions: Pick<RunInputOptions, "editorDefaults" | "lockedFields" | "injectedInput">;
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

export function presentOrUndefined<T extends object>(value: T | undefined): T | undefined {
  return value && Object.keys(value).length > 0 ? value : undefined;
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
    inputOptions: { editorDefaults: settings.values, lockedFields: settings.locked },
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
    inputOptions: { injectedInput: inputPatch },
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
interface RunRequest extends Pick<
  RunPipelineParams,
  "launchedBy" | "clientTools" | "loopLimits" | "openingEntries"
> {
  input: Record<string, unknown> | undefined;
  /** The input of the run it replays, in place of `input`. */
  replayed?: Record<string, unknown>;
  continuation?: RunContinuation | undefined;
}

/** Resolves once the run's row exists and its loop is dispatched; a refusal leaves nothing behind. */
export async function launchRun(
  door: RunLaunchDoor,
  definition: RunDefinition,
  request: RunRequest,
): Promise<{ runId: string; packageId: string; warnings: ResolutionFieldError[] }> {
  // Before the input's files and the inline package: refused while run capacity is starting.
  assertRunCapacityReady();
  const { caller, audit, signal, ...recorded } = door;
  const { orgId, spaceId, actor } = caller;
  const { inputOptions, warnings, ...launched } = definition;
  const { agent } = launched;
  const { input, replayed, ...asked } = request;
  const inline = isInlineShadowPackageId(agent.id);
  if (!inline) await assertAssistantLaunch(agent.id, actor, door.launchedFrom);
  // The agent's input schema is for a message: results alone bring none.
  const answersAlone = !!asked.openingEntries?.length && input === undefined && !replayed;
  const previous = asked.continuation?.turns.at(-1);
  const question =
    previous?.status === "input_required" ? await questionOf({ orgId }, previous.runId) : undefined;
  if (question && answersAlone) {
    throw invalidRequest(
      `Run '${previous!.runId}' also asked a question, which the results do not answer: send a ` +
        "message with them.",
      "input",
    );
  }
  const inputSchema =
    agent.manifest.input?.schema && !answersAlone
      ? asJSONSchemaObject(agent.manifest.input.schema)
      : undefined;

  // Minted before the input is read: its files stream straight into the run's storage.
  const runId = prefixedId("run");
  let parsed: ParsedInput;
  let runWarnings: ResolutionFieldError[];
  try {
    parsed = await resolveRunInput(caller, { input }, runId, inputSchema, {
      ...(answersAlone ? {} : inputOptions),
      replayed,
      continuation: asked.continuation,
    });
    signal?.throwIfAborted();
    if (inline) {
      const givenBack = parsed.givenBackFiles?.map((file) => file.id);
      assertPromptFilesCoveredByInput(agent.prompt, parsed.input, inputSchema, givenBack);
      const createdBy = actor.type === "user" ? actor.id : null;
      await insertShadowPackage({ orgId, createdBy, agent });
    }
    runWarnings = await prepareAndExecuteRun({
      ...recorded,
      ...launched,
      ...asked,
      ...(question
        ? {
            openingEntries: [
              ...(asked.openingEntries ?? []),
              answerEntry(question, { in_message: true }),
            ],
          }
        : {}),
      runId,
      orgId,
      spaceId,
      actor,
      input: parsed.input ?? null,
      files: parsed.uploadedFiles,
      pendingFiles: parsed.pendingFiles,
      consumedFileIds: parsed.consumedFiles?.map((file) => file.id),
      givenBackFileIds: parsed.givenBackFiles?.map((file) => file.id),
      leftOutFiles: parsed.leftOutFiles,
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
    ...filesConsumedEvents(runId, parsed),
  ]);
  return { runId, packageId: agent.id, warnings: [...warnings, ...runWarnings] };
}

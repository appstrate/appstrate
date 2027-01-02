// SPDX-License-Identifier: Apache-2.0

import type { TokenUsage } from "@appstrate/shared-types";
import type { ResourceEntry as ToolMeta } from "@appstrate/shared-types";
import type { Bundle, LeftOutFile, RunLauncher } from "@appstrate/afps-runtime/bundle";
import type { ResolvedModel } from "../org-models.ts";
import type { ResolvedAgentResources } from "../run-limits.ts";
import type { RecordedMessage, ReportedMessage } from "@appstrate/core/agent-message";
import type { ClientTool } from "@appstrate/core/client-tools";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { DroppedIntegration } from "../integration-spawn-resolver.ts";
import type { ServedWithoutConnection } from "../integration-connection-resolver.ts";
import type { PiRunnerOptions } from "@appstrate/runner-pi";
import type { SandboxEgress } from "@appstrate/core/sandbox-egress";

export type { ToolMeta, TokenUsage };

/** How a run is given a file: with its message, in a field of its input, or as an inline run's context. */
export type FileOrigin =
  { kind: "message" } | { kind: "field"; name: string } | { kind: "context" };

/**
 * Reference to an input file surfaced to a run — origin, filename, MIME, and
 * size. File bytes are streamed into the run workspace during upload-consume,
 * so this carries metadata only (no content).
 *
 * `name` is the file's human display name (may collide across files);
 * `workspaceName` is the unique single-segment filename actually written into
 * the run's workspace at `workspace/files/<workspaceName>` — the prompt path
 * and the files manifest are both keyed on it (see run-file-naming.ts).
 */
export interface FileReference {
  /** Absent for a file given back. */
  origin?: FileOrigin;
  name: string;
  workspaceName: string;
  type: string;
  size: number;
  /** A file of an earlier turn of the conversation the run continues, not one of its input. */
  givenBack?: true;
  /** For a file given back: the earlier run it was an input of; absent when a run published it. */
  inputOf?: string;
}

/**
 * Platform-specific run configuration — everything that does NOT fit in the
 * AFPS {@link ExecutionContext} (auth material, infrastructure wiring,
 * run inputs). Passed alongside the AFPS context to the run loop so the canonical {@link ExecutionContext} stays platform-agnostic.
 */
export interface AppstrateRunPlan {
  // --- Bundle-derived (needed for prompt building + validation) ---
  /**
   * Parsed multi-package bundle. Single source of truth for the prompt
   * builder — skills, integrations, input/config/output schemas, and
   * dependency doc companions are all derived from this by
   * `buildPlatformPromptInputs` at prompt-build time.
   */
  bundle: Bundle;
  /** Raw Mustache prompt from the bundle. */
  rawPrompt: string;

  // --- LLM ---
  /**
   * Resolved model + credential. `label`/`credentialSource` are consumed by
   * the caller for the run record; the run loop reads a subscription's token
   * from the credential row (`credentialId`) at request time.
   */
  llmConfig: ResolvedModel;
  /** Effective agent/run generation controls, already capability-validated. */
  generationConfig?: ModelGenerationSettings;

  // --- Platform wiring ---
  /**
   * Signed run token authorising the sidecar's `/internal/*` calls back into
   * the platform. Required: a sidecar must never boot with an empty `RUN_TOKEN`.
   */
  runToken: string;
  /** Wall-clock budget of the run loop, in seconds. */
  timeout: number;
  /** Most model calls of the loop, the last one without tools (`PiRunnerOptions.maxModelCalls`). */
  maxModelCalls?: number;
  /** `answer`: the end of `timeout` ends the run normally, with what it wrote. */
  onDeadline?: PiRunnerOptions["onDeadline"];
  /** Who receives the run's result, when the launch says it: its row tells a chat and a run only. */
  launchedBy?: RunLauncher;
  /** The tools the application that launched it executes itself; absent when it declared none. */
  clientTools?: readonly ClientTool[];
  /** Canonical requested/effective allocation resolved before launch. */
  resources: ResolvedAgentResources;

  // --- What is said to the agent, as its run records it ---
  message?: RecordedMessage;
  reportedHistory?: readonly ReportedMessage[];

  // --- Files ---
  /**
   * Input-file references surfaced in the prompt ("## Files" section).
   * The file bytes themselves are streamed into the run workspace during
   * upload-consume — the plan carries only metadata, never the content.
   */
  files?: FileReference[];
  /** The files of the conversation the run continues that it goes without: its message names them. */
  leftOutFiles?: readonly LeftOutFile[];

  // --- Integrations ---
  /**
   * Integrations to spawn inside the sidecar. Built by
   * `resolveIntegrationSpawns` — one entry per declared, active,
   * and connected integration the agent depends on. Empty when the
   * agent declares no integrations or none are connected.
   */
  integrations?: ReadonlyArray<import("@appstrate/core/sidecar-types").IntegrationSpawnSpec>;
  /** Declared integrations (or connections) the launch left out: named in the prompt, or, for a
   * `required` one, ending the run. */
  droppedIntegrations?: ReadonlyArray<DroppedIntegration>;
  /** The integrations served without a credential: a server asking for one is refused as such. */
  servedWithoutConnection?: ReadonlyArray<ServedWithoutConnection>;
  /** `SANDBOX_EGRESS` at launch, set iff one of `integrations` requested a network of its own. */
  sandboxEgress?: SandboxEgress;
}

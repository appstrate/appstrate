// SPDX-License-Identifier: Apache-2.0

import type { TokenUsage } from "@appstrate/shared-types";
import type { ResourceEntry as ToolMeta } from "@appstrate/shared-types";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import type { ResolvedModel } from "../org-models.ts";
import type { ResolvedAgentResources } from "../run-limits.ts";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { DroppedIntegration } from "../integration-spawn-resolver.ts";
import type { ServedWithoutConnection } from "../integration-connection-resolver.ts";
import type { SandboxEgress } from "../runner-grants.ts";

export type { ToolMeta, TokenUsage };

/**
 * Reference to an input file surfaced to a run — field, filename, MIME, and
 * size. File bytes are streamed into the run workspace during upload-consume,
 * so this carries metadata only (no content).
 *
 * `name` is the file's human display name (may collide across files);
 * `workspaceName` is the unique single-segment filename actually written into
 * the run container at `workspace/files/<workspaceName>` — the prompt path
 * and the files manifest are both keyed on it (see run-file-naming.ts).
 */
export interface FileReference {
  fieldName: string;
  name: string;
  workspaceName: string;
  type: string;
  size: number;
}

/**
 * Platform-specific run configuration — everything that does NOT fit in the
 * AFPS {@link ExecutionContext} (auth material, infrastructure wiring,
 * container inputs). Passed alongside the AFPS context to the Pi container
 * executor so the canonical {@link ExecutionContext} stays platform-agnostic.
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
   * the caller for the run record; the sidecar re-pulls fresh OAuth tokens
   * from the credential row (`credentialId`) at request time. Passed
   * through here verbatim — the executor only reads the inference fields.
   */
  llmConfig: ResolvedModel;
  /** Effective agent/run generation controls, already capability-validated. */
  generationConfig?: ModelGenerationSettings;

  // --- Platform wiring ---
  /**
   * Signed run token authorising the sidecar's `/internal/*` calls back into
   * the platform. The platform URL is resolved by the container orchestrator
   * at spawn time, not surfaced on this plan.
   *
   * REQUIRED. It was optional for "runners that don't expose a callback API",
   * a distinction from the multi-runner era — there is one runner now and
   * `run-context-builder` always signs a token for it. The optionality only
   * survived as a `?? ""` at the spawn site, which would have booted a sidecar
   * with an EMPTY `RUN_TOKEN` instead of failing. Requiring the field turns
   * that silent-empty-credential path into a compile error.
   */
  runToken: string;
  /** Outbound HTTP proxy, if any. */
  proxyUrl?: string | null;
  /** Seconds cap on the container lifetime. */
  timeout: number;
  /** Canonical requested/effective allocation resolved before launch. */
  resources: ResolvedAgentResources;

  // --- Files ---
  /**
   * Input-file references surfaced in the prompt ("## Files" section).
   * The file bytes themselves are streamed into the run workspace during
   * upload-consume — the plan carries only metadata, never the content.
   */
  files?: FileReference[];

  // --- Integrations ---
  /**
   * Integrations to spawn inside the sidecar. Built by
   * `resolveIntegrationSpawns` — one entry per declared, active,
   * and connected integration the agent depends on. Empty when the
   * agent declares no integrations or none are connected.
   */
  integrations?: ReadonlyArray<import("@appstrate/core/sidecar-types").IntegrationSpawnSpec>;
  /** Declared integrations (or connections) the run starts without — named in the prompt. */
  droppedIntegrations?: ReadonlyArray<DroppedIntegration>;
  /** The integrations served without a credential: a server asking for one is refused as such. */
  servedWithoutConnection?: ReadonlyArray<ServedWithoutConnection>;
  /**
   * The network ceiling the run's sandbox starts under (`SANDBOX_EGRESS` at launch): set exactly
   * when one of `integrations` is local, i.e. the run has a sandbox. Recorded on the run, told in
   * the prompt.
   */
  sandboxEgress?: SandboxEgress;
}

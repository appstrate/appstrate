// SPDX-License-Identifier: Apache-2.0

/**
 * Platform runtime capability types — structural contracts shared between
 * apps/api and the published @appstrate/core package (sandbox backend,
 * inline-run body, pub/sub).
 *
 * This file is type-only (no runtime code). The concrete implementations live
 * in apps/api; consumers reference these shapes without reaching into apps/api
 * internals.
 */

import type { LaunchMessage } from "./agent-message.ts";
import type { SidecarLaunchSpec } from "./sidecar-types.ts";
import type { ModelGenerationSettings } from "./model-generation.ts";

// Re-export sidecar config types from the dedicated module for convenience.
export type { SidecarConfig, SidecarLaunchSpec } from "./sidecar-types.ts";

// ---------------------------------------------------------------------------
// Actor — who initiated an operation
// ---------------------------------------------------------------------------

/**
 * Identifies who initiated a run or API call — a dashboard user (BA user)
 * or an end-user impersonated via `Appstrate-User`. Kept as a thin
 * discriminated union so modules can narrow by `type` without importing
 * `@appstrate/connect`.
 */
export type Actor = { type: "user"; id: string } | { type: "end_user"; id: string };

// ---------------------------------------------------------------------------
// Sandbox value types
// ---------------------------------------------------------------------------

/** A run size: memory and CPU, as a sandbox backend applies them. */
export interface WorkloadResources {
  memoryBytes: number;
  nanoCpus: number;
}

/**
 * A sandbox id names containers, a network, a volume and host directories, and
 * is a label value and a URL path segment: run ids (`run_<uuid>`) and connect
 * ids (`connect_<hex>`) fit, nothing that could reach outside those names does.
 */
export const SANDBOX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Throws unless `id` is a sandbox id ({@link SANDBOX_ID_RE}). */
export function assertSandboxId(id: string): void {
  if (!SANDBOX_ID_RE.test(id)) {
    throw new Error(
      `Invalid sandbox id ${JSON.stringify(id)}: expected 1-64 characters of [A-Za-z0-9_-], starting with a letter or digit.`,
    );
  }
}

// ---------------------------------------------------------------------------
// SandboxBackend — structural contract
// ---------------------------------------------------------------------------

/**
 * What the platform asks a {@link SandboxBackend} to start. Every value is
 * decided by the platform; a backend applies them and takes nothing else from
 * the caller (images, mounts, published ports and limits are its own policy).
 */
export interface SandboxStartSpec {
  /**
   * The sandbox's identifier ({@link SANDBOX_ID_RE}): the run id, or the
   * connect id of a connect run.
   * Backends name and label every resource of the sandbox after it, and
   * {@link SandboxBackend.stopSandbox} finds them again by it.
   */
  readonly id: string;
  /** The sidecar this sandbox runs: its run token, sidecar token, egress and integrations. */
  readonly sidecar: SidecarLaunchSpec;
  /**
   * Whether the sandbox gets a workspace. Set by the platform when the run
   * binds an integration that provides one. The backend creates the workspace
   * and tells the sidecar how to reach its bytes; without one the sidecar
   * answers its "no workspace" refusal.
   */
  readonly workspace: boolean;
  /** The run size, applied to the runner that declares itself sized; `null` = no size. */
  readonly resources: WorkloadResources | null;
  /**
   * Last-resort lifetime ceiling (seconds) a backend MAY enforce on its own
   * side: it kills the sandbox once it outlives this bound. It matters only
   * when the platform's own timeout can no longer reach the sandbox (platform
   * death, or a partition between the platform and the backend), so the
   * platform sizes it above its own run timeout. Backends without host-side
   * enforcement ignore it.
   */
  readonly maxLifetimeSeconds: number;
}

/**
 * What every backend checks before it touches its engine: the id, and a run size
 * and a lifetime that are positive whole numbers.
 */
export function assertSandboxStartSpec(
  spec: Pick<SandboxStartSpec, "id" | "resources" | "maxLifetimeSeconds">,
): void {
  assertSandboxId(spec.id);
  if (spec.resources !== null) {
    for (const name of ["memoryBytes", "nanoCpus"] as const) {
      if (!isPositiveSafeInteger(spec.resources[name])) {
        throw new Error(`Invalid sandbox resources: ${name} must be a positive safe integer.`);
      }
    }
  }
  if (!isPositiveSafeInteger(spec.maxLifetimeSeconds)) {
    throw new Error(
      "Invalid sandbox lifetime: maxLifetimeSeconds must be a positive safe integer.",
    );
  }
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** A started sandbox. */
export interface SandboxHandle {
  readonly id: string;
  /**
   * HTTP base URL of the sidecar's control port, as the platform process
   * reaches it (`/health`, `/mcp`, the workspace gateway). How it is reached is
   * the backend's own topology.
   */
  readonly controlUrl: string;
}

/** What a {@link SandboxBackend.cleanupOrphans} pass reclaimed. */
export interface SandboxCleanupReport {
  /** Leftover isolation boundaries (network, microVM) reclaimed. */
  sandboxes: number;
  /** Leftover workspaces reclaimed. */
  workspaces: number;
}

/**
 * A backend that starts and stops sandboxes: the sidecar of a run (or of a
 * connect run), the runners it starts, and the run's workspace. The agent loop
 * itself runs in the platform process and reaches the sandbox only through
 * {@link SandboxHandle.controlUrl}.
 */
export interface SandboxBackend {
  /**
   * Image pre-pull, topology detection. Retried after a rejection until it
   * resolves once, so it must be safe to call again.
   */
  initialize(): Promise<void>;
  /** Release what the backend holds for its own lifetime. Started sandboxes are left to {@link stopSandbox}. */
  shutdown(): Promise<void>;
  /**
   * Reclaim only what is provably finished (exited workloads, leftovers no
   * running workload holds): several instances may share one backend, so a
   * backend never tears down a running sandbox it was not asked to stop by id.
   * The platform stops by id ({@link stopSandbox}) the sandboxes of the rows it owns.
   */
  cleanupOrphans(): Promise<SandboxCleanupReport>;
  /** Start a sandbox; resolves once its control port is addressable (not necessarily ready). */
  startSandbox(spec: SandboxStartSpec): Promise<SandboxHandle>;
  /**
   * Stop a sandbox and remove everything its start created, the runners its
   * sidecar started included. Idempotent: stopping a sandbox that is gone, or
   * was never started, succeeds.
   */
  stopSandbox(id: string): Promise<void>;
  /**
   * The ids of the sandboxes this backend currently runs (started and not yet
   * stopped), whoever started them: another instance sharing the backend
   * included. One id per sandbox, in no particular order. A sandbox whose
   * processes have all exited may be left out. The platform decides from its
   * own records which of them are its own to stop ({@link stopSandbox}).
   */
  listSandboxes(): Promise<readonly string[]>;
}

/**
 * How a sandbox backend applies {@link SandboxStartSpec.resources}. Absent
 * capabilities mean the backend does not apply the run size.
 */
export interface SandboxResourceCapabilities {
  /** Hard limits on the sized runner, or capacity used to size the whole sandbox. */
  readonly semantics: "limits" | "sizing";
  /** Optional CPU ceiling imposed by the backend's own sizing model. */
  readonly maxCpu?: number;
  /**
   * Optional percentage of guest RAM used to cap a RAM-backed writable root
   * that includes the workspace.
   */
  readonly writableRootTmpfsPercent?: number;
}

/**
 * Registration entry for a sandbox backend. Core registers its own (docker);
 * modules contribute more via `AppstrateModule.sandboxBackends()`. An instance
 * selecting an id no registration carries fails to boot.
 */
export interface SandboxBackendRegistration {
  /** Resource semantics declared explicitly; absence fails closed. */
  readonly resources?: SandboxResourceCapabilities;
  /**
   * Whether the backend sizes the workspace from the operator's
   * `WORKSPACE_TMPFS_SIZE_MB`. Only then does the prompt state the cap.
   * Absence fails closed (silent).
   */
  readonly appliesWorkspaceTmpfsCap?: boolean;
  /** Build the backend. Called once per process. */
  readonly create: () => SandboxBackend;
}

// ---------------------------------------------------------------------------
// Inline run — request body
// ---------------------------------------------------------------------------

/** Body accepted by the inline-run preflight/pipeline. All fields optional and validated downstream. */
export interface InlineRunBody {
  manifest?: unknown;
  prompt?: unknown;
  /** What is said to the agent, when `manifest` declares that it takes a message. */
  message?: LaunchMessage;
  input?: Record<string, unknown>;
  /** The finished inline run this one continues: `prompt` then says what is new. */
  previous_response_id?: string;
  modelId?: string | null;
  generation?: ModelGenerationSettings;
  /** `appfile://` URIs of the files the run is given for context, apart from its input. */
  context_files?: unknown;
  /**
   * Per-integration connection picks for THIS run (flat map:
   * `{ "@scope/integration": ["<connection_id>", ...] }`, the launch override). Read by the
   * preflight so a caller that disambiguates a `must_choose_connection` 409 by
   * re-posting its picks gets past the readiness gate — the same recovery loop
   * the cataloged run route supports.
   *
   * Optional but NOT nullable: both run routes reject an explicit `null` on the
   * wire, so a published type promising `| null` would describe a body the
   * server refuses. Omit the field to mean "no picks".
   */
  connection_overrides?: Record<string, string[]>;
}

// ---------------------------------------------------------------------------
// Pub/Sub — structural contract
// ---------------------------------------------------------------------------

/**
 * Abstract Pub/Sub interface.
 * Implementations: Redis (multi-instance) and local EventEmitter (single-instance).
 */
export interface PubSub {
  publish(channel: string, message: string): Promise<void>;
  subscribe(channel: string, handler: (message: string) => void): Promise<void>;
  unsubscribe(channel: string): Promise<void>;
  shutdown(): Promise<void>;
}

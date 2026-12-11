// SPDX-License-Identifier: Apache-2.0

/**
 * Sandbox backends: the table of backends that start and stop a run's sandbox,
 * keyed by backend id, and the accessors the rest of the platform reads.
 *
 * Core registers `docker`; modules contribute more through
 * `AppstrateModule.sandboxBackends()`. A duplicate id is a fatal boot error.
 * The instance's backend is the one `SANDBOX_ADAPTER` names. Absent or empty,
 * the instance has none, and a run that needs a sandbox is refused
 * ({@link assertSandboxBackend}); a value that names no registered backend is a
 * fatal boot error ({@link assertSandboxAdapterRegistered}).
 *
 * Security posture: a module's capability declaration carries operator trust
 * (code listed in `MODULES` already runs inside the API process), and the
 * capability accessors degrade fail-closed ("no capability") on an instance
 * with no backend.
 */

import { getEnv } from "@appstrate/env";
import type {
  SandboxBackend,
  SandboxBackendRegistration,
  SandboxResourceCapabilities,
} from "@appstrate/core/platform-types";
import { ApiError } from "../../lib/errors.ts";
import { DockerSandboxBackend } from "./docker-sandbox-backend.ts";

interface OwnedSandboxBackendRegistration extends SandboxBackendRegistration {
  /** Module id that contributed this backend ("core" for built-in ones). */
  readonly owner: string;
}

const SANDBOX_BACKENDS = new Map<string, OwnedSandboxBackendRegistration>();
const MAX_CPU = Math.floor(Number.MAX_SAFE_INTEGER / 1_000_000_000);

/**
 * Validate a backend's declared resource capabilities at the runtime boundary
 * (a module's declaration is untyped data by the time it gets here).
 */
function validateResourceCapabilities(prefix: string, capabilities: unknown): void {
  if (capabilities === undefined) return;
  if (typeof capabilities !== "object" || capabilities === null) {
    throw new Error(`${prefix}: expected an object.`);
  }

  const { semantics, maxCpu, writableRootTmpfsPercent } = capabilities as Record<string, unknown>;
  if (semantics !== "limits" && semantics !== "sizing") {
    throw new Error(`${prefix}: semantics must be "limits" or "sizing".`);
  }
  if (
    maxCpu !== undefined &&
    (!Number.isSafeInteger(maxCpu) || (maxCpu as number) <= 0 || (maxCpu as number) > MAX_CPU)
  ) {
    throw new Error(
      `${prefix}: maxCpu must be a positive safe integer whose nanoCPU conversion is safe.`,
    );
  }
  if (
    writableRootTmpfsPercent !== undefined &&
    (!Number.isSafeInteger(writableRootTmpfsPercent) ||
      (writableRootTmpfsPercent as number) < 1 ||
      (writableRootTmpfsPercent as number) > 100)
  ) {
    throw new Error(`${prefix}: writableRootTmpfsPercent must be a safe integer from 1 to 100.`);
  }
}

/**
 * Register a sandbox backend under `id`. Called by core (below) and for each
 * module's `sandboxBackends()` contribution. A duplicate id is fatal: the
 * second registration would silently shadow the first.
 */
export function registerSandboxBackend(
  id: string,
  registration: SandboxBackendRegistration,
  owner: string,
): void {
  const existing = SANDBOX_BACKENDS.get(id);
  if (existing) {
    throw new Error(
      `"${existing.owner}" and "${owner}" both declared sandbox backend ${JSON.stringify(id)}. ` +
        `Backend ids must be unique across core and loaded modules.`,
    );
  }
  validateResourceCapabilities(
    `Invalid resources for sandbox backend ${JSON.stringify(id)} from ${JSON.stringify(owner)}`,
    registration.resources,
  );
  SANDBOX_BACKENDS.set(id, { ...registration, owner });
}

function registerCoreSandboxBackends(): void {
  registerSandboxBackend(
    "docker",
    {
      // The run size is a hard limit on the runner that declares itself sized.
      resources: { semantics: "limits" },
      // The workspace volume is a tmpfs sized from `WORKSPACE_TMPFS_SIZE_MB`
      // (0 = plain disk-backed volume, reported verbatim).
      appliesWorkspaceTmpfsCap: true,
      create: () => new DockerSandboxBackend(),
    },
    "core",
  );
}

registerCoreSandboxBackends();

/** The backend registered under `id`, freshly built, or `null` when `id` names none. */
export function selectSandboxBackend(id: string): SandboxBackend | null {
  return SANDBOX_BACKENDS.get(id)?.create() ?? null;
}

function unknownAdapter(id: string): Error {
  const known = [...SANDBOX_BACKENDS.keys()].sort().join(", ");
  return new Error(
    `Unknown SANDBOX_ADAPTER ${JSON.stringify(id)}: registered sandbox backends are ${known}. ` +
      `If a module provides this backend (e.g. "firecracker"), add it to MODULES; ` +
      `leave SANDBOX_ADAPTER unset for an instance without a sandbox backend.`,
  );
}

/**
 * The registration `SANDBOX_ADAPTER` names, or `null` when it is absent.
 * Throws when it names no registered backend.
 */
function configuredRegistration(): SandboxBackendRegistration | null {
  const id = getEnv().SANDBOX_ADAPTER;
  if (id === undefined) return null;
  const registration = SANDBOX_BACKENDS.get(id);
  if (!registration) throw unknownAdapter(id);
  return registration;
}

/**
 * Fail boot when `SANDBOX_ADAPTER` names no registered backend. Called once the
 * modules have loaded, since a module may register the id it names.
 */
export function assertSandboxAdapterRegistered(): void {
  configuredRegistration();
}

/** `undefined` until first read; then the instance's backend, or `null` for none. */
let instance: SandboxBackend | null | undefined;

/**
 * The instance's sandbox backend, or `null` when it has none. Built once per
 * process. Throws when `SANDBOX_ADAPTER` names no registered backend.
 */
export function getSandboxBackend(): SandboxBackend | null {
  if (instance === undefined) instance = configuredRegistration()?.create() ?? null;
  return instance;
}

/** Why a run that needs a sandbox cannot start on an instance with no sandbox backend. */
export const SANDBOX_BACKEND_MISSING_DETAIL =
  "This run needs a sandbox (the terminal and files, or another integration that runs " +
  "locally), and this instance has no sandbox backend. An administrator enables one by " +
  "setting SANDBOX_ADAPTER (for example SANDBOX_ADAPTER=docker) in the platform's environment.";

/** Refuse, before any write, a launch that needs a sandbox on an instance that has none. */
export function assertSandboxBackend(): void {
  if (getSandboxBackend() !== null) return;
  throw new ApiError({
    status: 409,
    code: "sandbox_backend_missing",
    title: "Conflict",
    detail: SANDBOX_BACKEND_MISSING_DETAIL,
  });
}

/**
 * Resource semantics of the instance's backend: the one source for the run
 * size offered and the run size applied. Fail-closed: `undefined` without a
 * backend, so an instance with none offers no run size.
 */
export function sandboxBackendResources(): SandboxResourceCapabilities | undefined {
  return configuredRegistration()?.resources;
}

/** Whether the instance's backend sizes the workspace from `WORKSPACE_TMPFS_SIZE_MB`. Fail-closed. */
export function sandboxBackendAppliesWorkspaceTmpfsCap(): boolean {
  return configuredRegistration()?.appliesWorkspaceTmpfsCap ?? false;
}

/**
 * Test seam: replace the instance's backend (`null` = none), or forget it
 * (`undefined`) so the next {@link getSandboxBackend} selects again. Never call
 * in production code.
 */
export function _setSandboxBackendForTesting(backend: SandboxBackend | null | undefined): void {
  instance = backend;
}

/**
 * Restore the table to core's backends, dropping test and module
 * registrations, and forget the selected backend. Called by the module
 * loader's reset and by tests; never on a serving instance.
 */
export function _resetSandboxBackendRegistryForTesting(): void {
  SANDBOX_BACKENDS.clear();
  instance = undefined;
  registerCoreSandboxBackends();
}

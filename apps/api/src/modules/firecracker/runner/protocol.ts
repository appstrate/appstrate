// SPDX-License-Identifier: Apache-2.0

/**
 * Wire protocol between the platform's `firecracker` sandbox backend (its
 * HTTP client) and the `appstrate-runner` daemon.
 *
 * Single source of truth for both sides: the daemon (`./server.ts`)
 * validates every request body against these schemas, the client
 * (`../remote-sandbox-backend.ts`) types its calls from them.
 *
 * Wire casing note: this is an INTERNAL platform↔daemon protocol, not a
 * public HTTP API — the start body carries the `@appstrate/core`
 * `SandboxStartSpec` shape as-is (camelCase), the same way it crosses the
 * in-process backend boundary.
 *
 * SECURITY: `POST /v1/sandboxes` carries the run token and the credential
 * bundle env. The transport MUST be a trusted link — same host, private
 * network, or TLS via a reverse proxy — and every request carries the
 * shared bearer token. See ../README.md ("Security posture").
 */

import { z } from "zod";
import type { SidecarLaunchSpec } from "@appstrate/core/sidecar-types";

/**
 * Bumped on any wire-incompatible change, a route the client calls that an
 * older daemon lacks included (`GET /v1/sandboxes`, version 5). The client
 * refuses to start against a daemon speaking a different protocol.
 */
export const RUNNER_PROTOCOL_VERSION = 5;

/**
 * Safe sandbox-identifier charset. A sandbox id reaches the daemon
 * filesystem verbatim — `join(FIRECRACKER_DATA_DIR, id)` at start and
 * `<console-archive>/<id>.log` at teardown — and is a URL path segment of
 * the control relay, so it must START with an alphanumeric and thereafter
 * hold ONLY alphanumerics, `_` and `-`: no `.` (no `..` traversal), no
 * `/`/`\`, no `%`. Run ids (`run_<uuid>`) and connect ids (`connect_<hex>`)
 * fit.
 */
export const SANDBOX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/;

/**
 * Thrown by the engine when a sandbox is started for an id that already
 * owns one (live record OR a start still in flight). The daemon maps it to
 * HTTP 409 — a replayed or duplicated start must never allocate a second
 * TAP + subnet slot for the same id. Lives here (not orchestrator.ts)
 * because both wire sides share it: the server checks `instanceof` for the
 * status mapping without importing the whole engine.
 */
export class SandboxExistsError extends Error {
  constructor(id: string) {
    super(`a sandbox already exists for ${id} — refusing to allocate a duplicate`);
    this.name = "SandboxExistsError";
  }
}

const sandboxIdSchema = z.string().regex(SANDBOX_ID_RE, "sandbox id contains unsafe characters");

/**
 * `SidecarLaunchSpec` mirror. Loose: the daemon pins the one field it
 * inspects (`runToken`) and forwards the rest to the sidecar env builder
 * untouched, so an additive launch field needs no daemon redeploy.
 */
const sidecarLaunchSpecSchema = z.looseObject({
  runToken: z.string().min(1),
}) as unknown as z.ZodType<SidecarLaunchSpec>;

/**
 * The run size. The daemon sizes the microVM straight from these
 * (vm-config.ts derives guest MiB / vCPU, jail.ts the cgroup bounds), so
 * both are checked positive safe integers: a fraction, NaN or a value past
 * 2^53 never reaches a VM config or a cgroup file.
 */
const resourcesSchema = z.strictObject({
  memoryBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  nanoCpus: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

/**
 * `POST /v1/sandboxes` — `SandboxStartSpec`. `strictObject`: the daemon's
 * own contract, so an unknown key is a caller mistake (400), never a
 * silently dropped value.
 */
export const startSandboxBodySchema = z.strictObject({
  id: sandboxIdSchema,
  sidecar: sidecarLaunchSpecSchema,
  workspace: z.boolean(),
  resources: resourcesSchema.nullable(),
  /** Host-side lifetime ceiling — a non-positive bound would silently disable the safety kill. */
  maxLifetimeSeconds: z.number().int().positive(),
});

/** `POST /v1/sandboxes/stop` — idempotent: an unknown id is a 204 like a live one. */
export const stopSandboxBodySchema = z.strictObject({
  id: sandboxIdSchema,
});

/**
 * `GET /v1/sandboxes` — the ids of every sandbox the daemon holds, whoever
 * started it, a start still in flight included.
 */
export const listSandboxesResponseSchema = z.strictObject({
  sandboxes: z.array(sandboxIdSchema),
});

/** `GET /v1/health`. */
export const healthResponseSchema = z.object({
  ok: z.literal(true),
  adapter: z.literal("firecracker"),
  protocol: z.number().int(),
  initialized: z.boolean(),
  // Guest→platform self-verification result computed once at daemon boot
  // (see runner/net-probe.ts). `guestPathVerified` null = probe degraded or
  // skipped (tooling absent or platform down).
  platformReachable: z.boolean(),
  guestPathVerified: z.boolean().nullable(),
  // The installed guest artifacts' release; null when locally built (FIRECRACKER_ARTIFACTS_LOCAL).
  artifactsVersion: z.string().nullable(),
});

/** `POST /v1/sandboxes/reap` — sandboxes whose microVM had already exited. */
export const reapResponseSchema = z.object({
  sandboxes: z.number().int().nonnegative(),
});

/**
 * Every non-2xx JSON response body. `error` names no host path, command
 * line or credential (the daemon's log holds the detail); `code`, when
 * present, is a stable identifier of the failure.
 */
export const errorResponseSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
});

/** Route paths, shared so client and server can never drift. */
export const RUNNER_ROUTES = {
  health: "/v1/health",
  startSandbox: "/v1/sandboxes",
  /** `GET` on the start route's path. */
  listSandboxes: "/v1/sandboxes",
  stopSandbox: "/v1/sandboxes/stop",
  reapSandboxes: "/v1/sandboxes/reap",
  /** Hono pattern of the control relay (server side). */
  sandboxControl: "/v1/sandboxes/:id/control/*",
} as const;

/** Path prefix of one sandbox's control relay (client side); the sidecar path follows it. */
export function sandboxControlPrefix(id: string): string {
  return `/v1/sandboxes/${id}/control`;
}

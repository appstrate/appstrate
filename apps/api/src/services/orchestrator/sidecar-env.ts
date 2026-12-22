// SPDX-License-Identifier: Apache-2.0

/**
 * Sidecar env construction shared by the sandbox backends (docker,
 * firecracker).
 *
 * Two layers:
 *   - {@link buildBaseSidecarEnv} — the common per-run block (PORT,
 *     RUN_TOKEN, PLATFORM_API_URL, WORKSPACE_HANDLE_JSON, then the
 *     spec-driven assignments). Topology-owned differences are explicit
 *     params: the starting env, the port, and whether `RUN_ID` is stamped.
 *   - {@link applySpecToSidecarEnv} — ONLY the env vars derived from the
 *     `SidecarLaunchSpec` whose semantics are identical across topologies.
 *
 * Deliberately NOT covered here (backend-local, semantics differ):
 *   - `INTEGRATION_RUNTIME_ADAPTER` — docker pins "docker", firecracker
 *     pins "process"; each layers it after the base build.
 */

import {
  SIDECAR_MAX_LIFETIME_ENV,
  SIDECAR_NAMESPACES_ENV,
  SIDECAR_RUNNER_RESOURCES_ENV,
  SIDECAR_WORKSPACE_ENV,
  type SidecarLaunchSpec,
} from "@appstrate/core/sidecar-types";
import type { WorkspaceHandle } from "@appstrate/core/platform-types";

interface BaseSidecarEnvParams {
  spec: SidecarLaunchSpec;
  /**
   * Env the sidecar starts from — topology-owned. Docker and firecracker
   * pass `pickOperatorSidecarEnv()` (curated operator knobs only).
   */
  baseEnv: Record<string, string>;
  /** Sidecar listen port, as the env string (`"8080"` in-container and in-guest). */
  port: string;
  platformApiUrl: string;
  /**
   * Handed to the sidecar as WORKSPACE_HANDLE_JSON so its integration
   * runtime adapter can mount/wire the same shared surface into runner
   * workloads that opt in via the integration `_meta["dev.appstrate/workspace"]`.
   * Absent for a sandbox without a workspace: the variable is not set.
   */
  workspace?: WorkspaceHandle;
  /**
   * When set, emitted as RUN_ID so the sidecar can stamp
   * `appstrate.run=<runId>` on integration runner containers it spawns
   * (orphan-reaper correlation).
   */
  runId?: string;
}

/**
 * Build the sidecar env block common to every sandbox backend. Callers layer
 * their topology-specific extras (INTEGRATION_RUNTIME_ADAPTER) on the
 * returned record.
 */
export function buildBaseSidecarEnv(params: BaseSidecarEnvParams): Record<string, string> {
  const env: Record<string, string> = {
    ...params.baseEnv,
    PORT: params.port,
    RUN_TOKEN: params.spec.runToken,
    ...(params.runId !== undefined ? { RUN_ID: params.runId } : {}),
    PLATFORM_API_URL: params.platformApiUrl,
    ...(params.workspace !== undefined
      ? { WORKSPACE_HANDLE_JSON: JSON.stringify(params.workspace) }
      : {}),
  };
  // Forward the operator's internal-egress allowlist to the sidecar under the
  // same name, so a host the platform-side checks just exempted (internal model
  // endpoint, allowlisted remote MCP server) isn't re-blocked in-run by the
  // sidecar's own literal/fail-closed gates. Empty/unset ⇒ nothing exempted.
  // Validated at boot by the process that runs this: `@appstrate/env` in the
  // API, `runnerEnvSchema` in the Firecracker runner daemon. The sidecar
  // re-validates with the same parser (`parseSidecarEnv`).
  // Raw process.env read, NOT getEnv(): this also runs inside the standalone
  // firecracker runner daemon, which does not carry the platform's required env
  // vars (BETTER_AUTH_SECRET, …), so getEnv()'s fail-fast validation would
  // crash sidecar creation there.
  const egressAllowHosts = process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
  if (egressAllowHosts) env.EGRESS_ALLOW_INTERNAL_HOSTS = egressAllowHosts;
  applySpecToSidecarEnv(params.spec, env);
  return env;
}

/**
 * Apply the spec→env assignments common to both backends onto `target`.
 * Mutates `target` in place (the backends build their base env first, then
 * layer these on).
 */
export function applySpecToSidecarEnv(
  spec: SidecarLaunchSpec,
  target: Record<string, string>,
): void {
  // The platform↔sidecar secret: the run loop presents it on every control-port
  // request (`x-appstrate-sidecar-auth`); the sidecar compares the two.
  if (spec.sidecarAuthToken) target.SIDECAR_AUTH_TOKEN = spec.sidecarAuthToken;
  if (spec.proxyUrl) target.PROXY_URL = spec.proxyUrl;
  if (spec.modelContextWindow != null) {
    target.MODEL_CONTEXT_WINDOW = String(spec.modelContextWindow);
  }
  if (spec.modelMaxTokens != null) {
    target.MODEL_MAX_TOKENS = String(spec.modelMaxTokens);
  }
  // Integrations the sidecar spawns and serves on its `/mcp` surface. Each
  // entry carries the resolved spawn env (with live OAuth tokens / API keys);
  // the sidecar fetches the bundle bytes at boot.
  if (spec.integrations && spec.integrations.length > 0) {
    target.INTEGRATIONS_TO_SPAWN_JSON = JSON.stringify(spec.integrations);
  }
  // Connect mode: the sidecar runs `runConnectOnce` against this single
  // integration and serves the sealed result on `GET /connect/result` (no
  // `/mcp` surface).
  if (spec.connectLoginSpec) {
    target.CONNECT_LOGIN_JSON = JSON.stringify(spec.connectLoginSpec);
  }
  // Connect mode's AES-256 key: the sidecar seals the captured credential
  // bundle with it before serving it on `GET /connect/result`.
  if (spec.connectResultKey) {
    target.CONNECT_RESULT_KEY = spec.connectResultKey;
  }
  // Where the sidecar's workspace gateway reaches the run's workspace.
  if (spec.workspace) {
    target[SIDECAR_WORKSPACE_ENV] = JSON.stringify(spec.workspace);
  }
  // The run size, for the one runner that declares itself sized.
  if (spec.runnerResources) {
    target[SIDECAR_RUNNER_RESOURCES_ENV] = JSON.stringify(spec.runnerResources);
  }
  if (spec.namespaces) {
    target[SIDECAR_NAMESPACES_ENV] = spec.namespaces;
  }
  if (spec.maxLifetimeSeconds !== undefined) {
    target[SIDECAR_MAX_LIFETIME_ENV] = String(spec.maxLifetimeSeconds);
  }
}

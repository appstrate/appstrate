// SPDX-License-Identifier: Apache-2.0

/**
 * Validated env contract for the sidecar: the base block every sandbox backend
 * writes through `buildBaseSidecarEnv`, plus the run values `sidecar-env.ts`
 * serialises. A missing or malformed value is a launcher bug: it fails at boot.
 */

import { isIP } from "node:net";
import { normalizeHttpUrl } from "@appstrate/core/url";
import { parseEgressAllowInternalHosts } from "@appstrate/afps-shared/ssrf";
import { parseUpstreamProxyUrl, type UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";
import {
  SIDECAR_MAX_LIFETIME_ENV,
  SIDECAR_NAMESPACES_ENV,
  SIDECAR_RUNNER_RESOURCES_ENV,
  SIDECAR_WORKSPACE_ENV,
  sidecarRunnerResourcesSchema,
  sidecarWorkspaceSchema,
  type SidecarRunnerResources,
  type SidecarWorkspace,
} from "@appstrate/core/sidecar-types";

export interface SidecarEnv {
  platformApiUrl: string;
  runToken: string;
  runId?: string;
  port: number;
  /** `LISTEN_HOST`: the address the control port binds; all addresses when unset. */
  listenHost: string;
  /** `SIDECAR_AUTH_TOKEN`: what the platform presents on every control-port request but `/health`. */
  sidecarAuthToken: string;
  /** `PROXY_URL`, parsed once: null = no upstream proxy. */
  upstreamProxy: UpstreamProxy | null;
  /** `CONNECT_RESULT_KEY`, required with `CONNECT_LOGIN_JSON` (connect mode). */
  connectResultKey?: Buffer;
  /** `SIDECAR_WORKSPACE_JSON`: where the gateway reaches the workspace; absent = no workspace. */
  workspace?: SidecarWorkspace;
  /** `SIDECAR_RUNNER_RESOURCES_JSON`: the run size, for the sized runner only. */
  runnerResources?: SidecarRunnerResources;
  /** `SIDECAR_NAMESPACES=given`: the specs' namespaces are the platform's slots, never re-slotted. */
  givenNamespaces?: true;
  /** `SIDECAR_MAX_LIFETIME_SECONDS`: seconds from boot after which the sidecar stops; absent = none. */
  maxLifetimeSeconds?: number;
}

export class SidecarEnvError extends Error {
  override readonly name = "SidecarEnvError";
  readonly issues: ReadonlyArray<string>;
  constructor(issues: ReadonlyArray<string>) {
    super(`sidecar env invalid: ${issues.join("; ")}`);
    this.issues = issues;
  }
}

export function parseSidecarEnv(source: NodeJS.ProcessEnv = process.env): SidecarEnv {
  const issues: string[] = [];

  const platformApiUrl = source.PLATFORM_API_URL;
  if (!platformApiUrl) issues.push("PLATFORM_API_URL: required");
  else if (normalizeHttpUrl(platformApiUrl) === null)
    issues.push(`PLATFORM_API_URL: must be an http(s) URL (got "${platformApiUrl}")`);

  const runToken = source.RUN_TOKEN;
  if (!runToken) issues.push("RUN_TOKEN: required");

  const sidecarAuthToken = source.SIDECAR_AUTH_TOKEN;
  if (!sidecarAuthToken) issues.push("SIDECAR_AUTH_TOKEN: required");

  const port = parsePort("PORT", source.PORT, issues);

  const listenHost = source.LISTEN_HOST || "0.0.0.0";
  if (isIP(listenHost) === 0) {
    issues.push(`LISTEN_HOST: must be an IP address (got "${listenHost}")`);
  }

  const connectResultKey = parseConnectResultKey(source, issues);
  for (const m of parseEgressAllowInternalHosts(source.EGRESS_ALLOW_INTERNAL_HOSTS).invalid) {
    issues.push(`EGRESS_ALLOW_INTERNAL_HOSTS: ${m}`);
  }

  // Never quote the value: it can carry the proxy's credentials.
  const upstreamProxy = parseUpstreamProxyUrl(source.PROXY_URL);
  if (!upstreamProxy.ok) issues.push(`PROXY_URL: ${upstreamProxy.reason}`);
  const workspace = parseJsonEnv(source, SIDECAR_WORKSPACE_ENV, sidecarWorkspaceSchema, issues);
  const runnerResources = parseJsonEnv(
    source,
    SIDECAR_RUNNER_RESOURCES_ENV,
    sidecarRunnerResourcesSchema,
    issues,
  );
  const namespaces = source[SIDECAR_NAMESPACES_ENV];
  if (namespaces !== undefined && namespaces !== "given") {
    issues.push(`${SIDECAR_NAMESPACES_ENV}: must be "given" when set (got "${namespaces}")`);
  }
  const lifetime = source[SIDECAR_MAX_LIFETIME_ENV];
  const maxLifetimeSeconds = lifetime === undefined ? undefined : Number(lifetime);
  if (
    maxLifetimeSeconds !== undefined &&
    (!/^\d+$/.test(lifetime!) ||
      !Number.isSafeInteger(maxLifetimeSeconds) ||
      maxLifetimeSeconds <= 0)
  ) {
    issues.push(`${SIDECAR_MAX_LIFETIME_ENV}: must be a positive whole number of seconds`);
  }

  if (issues.length > 0) throw new SidecarEnvError(issues);

  return {
    platformApiUrl: platformApiUrl!,
    runToken: runToken!,
    ...(source.RUN_ID && { runId: source.RUN_ID }),
    port: port!,
    listenHost,
    sidecarAuthToken: sidecarAuthToken!,
    upstreamProxy: upstreamProxy.ok ? upstreamProxy.proxy : null,
    ...(connectResultKey ? { connectResultKey } : {}),
    ...(workspace ? { workspace } : {}),
    ...(runnerResources ? { runnerResources } : {}),
    ...(namespaces === "given" ? { givenNamespaces: true as const } : {}),
    ...(maxLifetimeSeconds !== undefined ? { maxLifetimeSeconds } : {}),
  };
}

/** A JSON env var decoded by `schema`; absent → `undefined`, malformed → an issue (never logged whole). */
function parseJsonEnv<T>(
  source: NodeJS.ProcessEnv,
  name: string,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  issues: string[],
): T | undefined {
  const raw = source[name];
  if (raw === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    issues.push(`${name}: not valid JSON`);
    return undefined;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    issues.push(`${name}: does not match its contract`);
    return undefined;
  }
  return parsed.data;
}

/** Without it a connect-run cannot hand its bundle over without exposing it, so it refuses. */
function parseConnectResultKey(source: NodeJS.ProcessEnv, issues: string[]): Buffer | undefined {
  if (!source.CONNECT_LOGIN_JSON) return undefined;
  if (!source.CONNECT_RESULT_KEY) {
    issues.push("CONNECT_RESULT_KEY: required in connect mode");
    return undefined;
  }
  const key = Buffer.from(source.CONNECT_RESULT_KEY, "base64");
  if (key.length !== 32) issues.push("CONNECT_RESULT_KEY: must decode to 32 bytes (AES-256 key)");
  return key;
}

function parsePort(name: string, raw: string | undefined, issues: string[]): number | null {
  if (!raw) {
    issues.push(`${name}: required`);
    return null;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    issues.push(`${name}: must be an integer in 1-65535 (got "${raw}")`);
    return null;
  }
  return port;
}

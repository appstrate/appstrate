// SPDX-License-Identifier: Apache-2.0

/**
 * Validated env contract for the sidecar: the base block every orchestrator
 * writes through `buildBaseSidecarEnv`, plus the run values `sidecar-env.ts`
 * serialises. A missing or malformed value is a launcher bug: it fails at boot.
 */

import { isIP } from "node:net";
import { normalizeHttpUrl } from "@appstrate/core/url";
import { parseEgressAllowInternalHosts } from "@appstrate/afps-shared/ssrf";
import { parseUpstreamProxyUrl, type UpstreamProxy } from "@appstrate/afps-shared/upstream-proxy";

export interface SidecarEnv {
  platformApiUrl: string;
  runToken: string;
  runId?: string;
  port: number;
  /** The agent's forward proxy listener — its own port, never derived from `port`. */
  forwardProxyPort: number;
  /** `LISTEN_HOST`: the address both listeners bind; loopback in process mode, else all. */
  listenHost: string;
  /** Absent on a connect-run, which never serves the agent surface. */
  sidecarAuthToken?: string;
  /** `PROXY_URL`, parsed once: null = no upstream proxy. */
  upstreamProxy: UpstreamProxy | null;
  /** `CONNECT_RESULT_KEY`, required with `CONNECT_LOGIN_JSON` (connect mode). */
  connectResultKey?: Buffer;
}

export class SidecarEnvError extends Error {
  override readonly name = "SidecarEnvError";
  readonly issues: ReadonlyArray<string>;
  constructor(issues: ReadonlyArray<string>) {
    // One line: connect mode relays this message on a single stdout sentinel.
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

  const port = parsePort("PORT", source.PORT, issues);
  const forwardProxyPort = parsePort("FORWARD_PROXY_PORT", source.FORWARD_PROXY_PORT, issues);
  if (port !== null && port === forwardProxyPort)
    issues.push(`FORWARD_PROXY_PORT: must differ from PORT (both "${port}")`);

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
  // Bun's fetch sends a host its startup `NO_PROXY` lists direct, whatever proxy a
  // call names: the api_call transport would silently skip the instance proxy.
  for (const name of ["NO_PROXY", "no_proxy"]) {
    if (upstreamProxy.ok && upstreamProxy.proxy && source[name]?.trim()) {
      issues.push(
        `${name}: must be unset while PROXY_URL is set (its hosts would bypass the proxy)`,
      );
    }
  }

  if (issues.length > 0) throw new SidecarEnvError(issues);

  return {
    platformApiUrl: platformApiUrl!,
    runToken: runToken!,
    ...(source.RUN_ID && { runId: source.RUN_ID }),
    port: port!,
    forwardProxyPort: forwardProxyPort!,
    listenHost,
    ...(source.SIDECAR_AUTH_TOKEN ? { sidecarAuthToken: source.SIDECAR_AUTH_TOKEN } : {}),
    upstreamProxy: upstreamProxy.ok ? upstreamProxy.proxy : null,
    ...(connectResultKey ? { connectResultKey } : {}),
  };
}

/** Without it a connect-run cannot emit its bundle without leaking it, so it refuses. */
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

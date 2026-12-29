// SPDX-License-Identifier: Apache-2.0

/**
 * Remote MCP-server tool-parity check (`integration` + `source.kind:remote`).
 *
 * Opens an outbound Streamable-HTTP MCP client to `source.remote.url`
 * (reusing `createMcpHttpClient`), lists tools, and diffs against the
 * manifest's `tools_policy` keys, in both directions (an `api_call` is the platform's, not the server's).
 *
 * This is a MONITOR check, not a gate: the server is upstream-controlled and
 * can change or go down at any time. Severity reflects that —
 *   - a real parity mismatch (we got a tool list and it differs)  → FAIL
 *   - an SSRF-blocked target (manifest points at internal infra)   → FAIL
 *   - can't test (no credential, or upstream unreachable/auth-gated) → WARN
 *
 * Credentials are opt-in via {@link resolveAccessToken}; absent → the server is
 * probed with its {@link LISTING_KEYS} entry, else its published catalog is read
 * instead ({@link PUBLISHED_CATALOGS}), else it is probed pre-auth and, if that
 * is rejected, reported as a skipped WARN.
 */

import { maskQueryCredential } from "@appstrate/afps-shared/delivery-http";
import { createMcpHttpClient } from "@appstrate/mcp-transport";
import { getApiCallConfigs, type IntegrationManifest } from "@appstrate/core/integration";
import type { SystemPackageEntry } from "@appstrate/core/system-packages";
import type { Finding } from "./types.ts";
import { diffToolSets } from "./tool-diff.ts";
import { resolveAccessToken } from "./creds.ts";
import { LISTING_KEYS } from "./probes.ts";
import { PUBLISHED_CATALOGS, checkPublishedCatalog, withoutLeftOut } from "./published-catalog.ts";
import { ssrfGuardedFetch } from "./ssrf-fetch.ts";
import { listAllTools, type LiveTool } from "./mcp-list.ts";
import { writeSnapshot } from "./snapshot.ts";
import { renderForConformance } from "./variables.ts";
import { applyAuth, firstAuthKey } from "./auth-live.ts";

const CHECK = "mcp-remote-parity";
const CONNECT_TIMEOUT_MS = 20_000;

interface RemoteParityOptions {
  /** Write the full live tool surface to this dir (uploaded as a CI artifact). */
  snapshotDir?: string;
  /** Listings of the publishers' own servers, written by `list-published-servers.ts`. */
  publishedServers?: string;
}

/** `source.remote.url` from a remote integration manifest. */
export function remoteUrl(manifest: Record<string, unknown>): string | undefined {
  const source = manifest.source;
  if (source && typeof source === "object") {
    const remote = (source as { remote?: unknown }).remote;
    if (remote && typeof remote === "object") {
      const url = (remote as { url?: unknown }).url;
      if (typeof url === "string") return url;
    }
  }
  return undefined;
}

/** The server's tools the manifest declares: `tools_policy` but for the platform's own `api_call`s. */
export function declaredServerTools(manifest: Record<string, unknown>): string[] {
  const tp = manifest.tools_policy;
  if (!tp || typeof tp !== "object" || Array.isArray(tp)) return [];
  const own = new Set(
    getApiCallConfigs(manifest as unknown as IntegrationManifest).flatMap((config) => [
      config.toolName,
      config.uploadToolName,
    ]),
  );
  return Object.keys(tp).filter((name) => !own.has(name));
}

/**
 * `url` with `token` delivered per the manifest's FIRST auth (the auth-live
 * probe's default) through the runtime's own resolver — so an
 * `X-Browser-Use-API-Key` api_key goes out bare in that header, an oauth2 as
 * `Authorization: Bearer`, a query key on the URL. Of the headers, only the
 * credential's: the MCP transport sets its own `Accept`. `redact` masks a query
 * key in a message that quotes the URL.
 */
export function authedEndpoint(
  url: string,
  manifest: Record<string, unknown>,
  token: string | undefined,
): { url: string; headers: Record<string, string>; redact: (message: string) => string } {
  const authKey = firstAuthKey(manifest);
  const request = authKey && token ? applyAuth(url, manifest, token, authKey) : null;
  if (!request) return { url, headers: {}, redact: (message) => message };
  const { credential } = request;
  return {
    url: request.url,
    headers: credential.in === "header" ? { [credential.name]: credential.value } : {},
    redact: maskQueryCredential(credential),
  };
}

function isSsrfError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("SSRF guard");
}

/** Connect to the remote server, list tools, and diff against the manifest. */
export async function checkMcpRemoteParity(
  entry: SystemPackageEntry,
  opts: RemoteParityOptions = {},
): Promise<Finding[]> {
  const manifest = entry.manifest;
  const declaredUrl = remoteUrl(manifest);
  if (!declaredUrl) {
    return [
      {
        packageId: entry.packageId,
        check: CHECK,
        severity: "fail",
        message: "remote integration declares no source.remote.url",
      },
    ];
  }

  const declared = declaredServerTools(manifest);

  // Token: minted fresh from a refresh credential when configured. A dead
  // refresh token is a "couldn't test" (WARN), not a parity failure.
  let token: string | undefined;
  try {
    token = (await resolveAccessToken(entry)) ?? LISTING_KEYS[entry.packageId];
  } catch (err) {
    return [
      {
        packageId: entry.packageId,
        check: CHECK,
        severity: "warn",
        message: `credential refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }

  const published = PUBLISHED_CATALOGS[entry.packageId];
  if (published && !token) {
    return checkPublishedCatalog(entry, published, declared, {
      check: CHECK,
      publishedServers: opts.publishedServers,
    });
  }

  // A URL template (AFPS §7.12) is tested against one instance: the variables' defaults or
  // CONFORMANCE_VARIABLES. Without one there is nothing to contact — a "couldn't test".
  const rendered = renderForConformance(entry, declaredUrl);
  if ("skip" in rendered) {
    return [{ packageId: entry.packageId, check: CHECK, severity: "warn", message: rendered.skip }];
  }
  const url = rendered.url;

  const endpoint = authedEndpoint(url, manifest, token);
  const cantTest = (err: unknown): Finding => {
    const detail = endpoint.redact(err instanceof Error ? err.message : String(err));
    return {
      packageId: entry.packageId,
      check: CHECK,
      severity: "warn",
      message: token
        ? `live check failed: ${detail}`
        : `could not list tools (${detail}); no credential configured — skipped`,
    };
  };

  let client: Awaited<ReturnType<typeof createMcpHttpClient>>;
  try {
    client = await createMcpHttpClient(endpoint.url, {
      fetch: ssrfGuardedFetch,
      defaultTimeoutMs: CONNECT_TIMEOUT_MS,
      extraHeaders: endpoint.headers,
    });
  } catch (err) {
    if (isSsrfError(err)) {
      return [
        {
          packageId: entry.packageId,
          check: CHECK,
          severity: "fail",
          message: `SSRF guard blocked source.remote.url (${url})`,
        },
      ];
    }
    return [cantTest(err)];
  }

  try {
    const live: LiveTool[] = await listAllTools(client);
    const provided = live.map((t) => t.name);

    // Snapshot the full live surface (name + description + schema) for the CI
    // artifact — fetched fresh each run, never committed, diffed run-to-run.
    if (opts.snapshotDir) await writeSnapshot(opts.snapshotDir, entry.packageId, live);

    const findings = diffToolSets(
      entry.packageId,
      declared,
      withoutLeftOut(entry.packageId, provided),
      { check: CHECK },
    );

    if (findings.length === 0) {
      findings.push({
        packageId: entry.packageId,
        check: CHECK,
        severity: "info",
        message: `parity ok — ${provided.length} tools (${declared.length} declared)`,
      });
    }
    return findings;
  } catch (err) {
    if (isSsrfError(err)) {
      return [
        {
          packageId: entry.packageId,
          check: CHECK,
          severity: "fail",
          message: `SSRF guard blocked a discovery URL for ${url}`,
        },
      ];
    }
    return [cantTest(err)];
  } finally {
    await client.close().catch(() => {});
  }
}

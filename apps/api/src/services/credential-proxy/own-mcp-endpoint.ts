// SPDX-License-Identifier: Apache-2.0

/**
 * A run's MCP exchange with this instance's own MCP endpoint, served in-process instead of over
 * the network: the request is the one the credential proxy built (injected credential, body), so
 * auth, RBAC, audit and rate limits are the HTTP path's, and the dispatch carries what launched it
 * (`runs.origin_*`). Whether a URL is that endpoint is decided from server config alone.
 */

import { getEnv } from "@appstrate/env";
import type { LaunchOrigin } from "../../lib/internal-dispatch.ts";
import { mcpBindingOfPath, type McpResourceBinding } from "../../lib/audiences.ts";

/**
 * The binding of `href` when it is canonically this instance's MCP endpoint: `APP_URL`'s origin
 * (scheme, host, port) and the mounted `/api/mcp/o/<org>[/s/<space>]` path, with no userinfo,
 * query or fragment. Any other spelling (a lookalike host, another port or path) is not ours.
 */
export function ownMcpEndpoint(href: string): McpResourceBinding | undefined {
  const url = URL.parse(href);
  if (!url || url.href !== href) return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  if (url.origin !== new URL(getEnv().APP_URL).origin) return undefined;
  return mcpBindingOfPath(url.pathname);
}

/**
 * The transport of an exchange whose target is {@link ownMcpEndpoint}: `href` alone is dispatched
 * in-process, with `origin`. Any other URL (a hop elsewhere) is refused, never sent.
 */
export function inProcessMcpFetch(href: string, origin: LaunchOrigin): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== href) {
      throw new Error("Only the platform's own MCP endpoint is served in-process");
    }
    // Loaded on use: the platform app reaches the services back through the OpenAPI document.
    const { dispatchInProcess } = await import("../../lib/platform-app.ts");
    return dispatchInProcess(new Request(url, init), { origin });
  }) as typeof fetch;
}

/**
 * {@link inProcessMcpFetch} for a run of `orgId`, when `href` is this instance's MCP endpoint of
 * that same organization. The origin names rows of the launching run's organization, so another
 * organization's endpoint is reached over the network, as any other MCP server, and launches with
 * none.
 */
export function inProcessOwnOrgMcpFetch(
  href: string,
  orgId: string,
  origin: () => LaunchOrigin,
): typeof fetch | undefined {
  return ownMcpEndpoint(href)?.orgId === orgId ? inProcessMcpFetch(href, origin()) : undefined;
}

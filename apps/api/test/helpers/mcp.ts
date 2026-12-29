// SPDX-License-Identifier: Apache-2.0

/** Calling the platform's per-org MCP endpoint (`/api/mcp/o/:org`) from a test. */

import { modernMcpRequestInit } from "@appstrate/mcp-transport/testing";
import { orgOnlyHeaders, type TestContext } from "./auth.ts";
import { getMcpOrgResourceUri } from "../../src/lib/audiences.ts";
import { internalDispatchHeader } from "../../src/lib/internal-dispatch.ts";
import mcpModule from "../../src/modules/mcp/index.ts";
import {
  authorizationCodeFlow,
  type TestAppLike,
} from "../../src/modules/oidc/test/helpers/authorization-code-flow.ts";
import { overrideJwks } from "../../src/modules/oidc/services/enduser-token.ts";

export const MCP_ACCEPT = "application/json, text/event-stream";

/**
 * Pseudo-key a test's headers use to name the space of the URL
 * (`/api/mcp/o/:org/s/:space`) — not a header name, so it can never reach the
 * wire. Set it with {@link inSpace}.
 */
const MCP_SPACE = "mcp:space";

/** A session caller's MCP headers, pinned by URL to the context's default space. */
export function mcpAuthHeaders(ctx: TestContext): Record<string, string> {
  return inSpace(orgOnlyHeaders(ctx), ctx.defaultSpaceId);
}

/** `headers` for a connection pinned by URL to `spaceId`. */
export function inSpace(headers: Record<string, string>, spaceId: string): Record<string, string> {
  return { ...headers, [MCP_SPACE]: spaceId };
}

/** The MCP endpoint for the org the headers' `X-Org-Id` names, pinned to their space if any. */
export function mcpPath(headers: Record<string, string>): string {
  const space = headers[MCP_SPACE];
  return `/api/mcp/o/${headers["X-Org-Id"]}${space ? `/s/${space}` : ""}`;
}

/** The headers a test sends to the MCP endpoint: its own, less the URL's space. */
export function mcpHeaders(headers: Record<string, string>): Record<string, string> {
  const { [MCP_SPACE]: _inUrl, ...sent } = headers;
  return sent;
}

export interface JsonRpcEnvelope {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface RequestTarget {
  request(input: string, init?: RequestInit): Response | Promise<Response>;
}

/** POST a JSON-RPC message to the caller's per-org endpoint on `app`, parse the envelope. */
export function mcpRpc(app: RequestTarget) {
  return async (
    headers: Record<string, string>,
    message: Record<string, unknown>,
    requestOrigin = "",
  ): Promise<{ status: number; envelope: JsonRpcEnvelope }> => {
    const res = await app.request(`${requestOrigin}${mcpPath(headers)}`, {
      method: "POST",
      headers: { ...mcpHeaders(headers), "content-type": "application/json", Accept: MCP_ACCEPT },
      body: JSON.stringify(message),
    });
    const text = await res.text();
    return { status: res.status, envelope: text ? (JSON.parse(text) as JsonRpcEnvelope) : {} };
  };
}

/**
 * `invoke_operation` with `args` on the MCP `endpoint`, as `caller` (a bearer, or the headers to
 * send): the status and body the re-entered route answered.
 */
export async function invokeOperation(
  app: RequestTarget,
  endpoint: string,
  caller: string | Record<string, string>,
  args: { operation_id: string } & Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(endpoint, {
    method: "POST",
    headers: {
      ...(typeof caller === "string" ? { Authorization: `Bearer ${caller}` } : caller),
      "content-type": "application/json",
      Accept: MCP_ACCEPT,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "invoke_operation", arguments: args },
    }),
  });
  const envelope = (await res.json()) as JsonRpcEnvelope;
  const content = envelope.result?.content as Array<{ text: string }>;
  return JSON.parse(content[0]!.text) as { status: number; body: Record<string, unknown> };
}

/**
 * A request of MCP 2026-07-28 (`modernMcpRequestInit`) to the caller's endpoint on `app`, under
 * Claude Code's client identity and declaring the Skills extension.
 */
export function mcpModernRpc(app: RequestTarget) {
  return async (
    headers: Record<string, string>,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<{ status: number; response: Response; envelope: JsonRpcEnvelope }> => {
    const init = modernMcpRequestInit(method, params, {
      clientInfo: { name: "claude-code", version: "2.1.335" },
      clientCapabilities: { extensions: { "io.modelcontextprotocol/skills": {} } },
    });
    const sent = new Headers(mcpHeaders(headers));
    for (const [name, value] of Object.entries(init.headers)) sent.set(name, value);
    const response = await app.request(mcpPath(headers), { ...init, headers: sent });
    const text = await response.clone().text();
    return {
      status: response.status,
      response,
      envelope: text ? (JSON.parse(text) as JsonRpcEnvelope) : {},
    };
  };
}

/** The JSON-RPC messages an SSE response body carries, one per `data:` event, in order. */
export function sseMessages(text: string): Array<JsonRpcEnvelope & { method?: string }> {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice("data:".length)) as JsonRpcEnvelope & { method?: string });
}

const INSTANCE_REDIRECT_URI = "http://localhost:9917/callback";

/**
 * Registers an MCP client (DCR) for the org of `ctx` and returns its id and `authorize`: the
 * authorization-code flow of `ctx.user`, by default for the org's MCP resource and both MCP scopes.
 * `scope: undefined` sends a request that names none.
 */
export async function registerMcpClient(app: TestAppLike, ctx: TestContext) {
  // The org's MCP audience row, as the module writes it when the org is created.
  await mcpModule.events!.onOrgCreate!(ctx.orgId, ctx.user.email);
  // `truncateAll` deleted the signing key the verifier cached: drop the cached key set, which it
  // otherwise re-reads at most once per 30 s.
  overrideJwks(null);
  const registered = await app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "MCP client (test)",
      redirect_uris: [INSTANCE_REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const authorize = (request: { scope?: string | undefined; resource?: string } = {}) =>
    authorizationCodeFlow(app, {
      cookie: ctx.cookie,
      clientId,
      redirectUri: INSTANCE_REDIRECT_URI,
      scope: "openid mcp:read mcp:invoke",
      resource: getMcpOrgResourceUri(ctx.orgId),
      ...request,
    });
  return { clientId, authorize };
}

/**
 * A real MCP instance token for `ctx.user` in `ctx.orgId`: the `user` principal an external MCP
 * client holds. See {@link registerMcpClient} for `request`.
 */
export async function mintMcpInstanceToken(
  app: TestAppLike,
  ctx: TestContext,
  request: { scope?: string | undefined; resource?: string } = {},
): Promise<string> {
  const { authorize } = await registerMcpClient(app, ctx);
  return String((await authorize(request)).token.access_token);
}

/**
 * The headers an MCP instance token reaches a REST route with when `invoke_operation` re-enters
 * in-process: the bearer, the org, and the dispatch marker.
 */
export async function mcpInstanceDispatchHeaders(
  app: TestAppLike,
  ctx: TestContext,
): Promise<Record<string, string>> {
  const [name, value] = internalDispatchHeader();
  return {
    Authorization: `Bearer ${await mintMcpInstanceToken(app, ctx)}`,
    "X-Org-Id": ctx.orgId,
    [name]: value,
  };
}

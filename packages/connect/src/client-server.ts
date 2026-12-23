// SPDX-License-Identifier: Apache-2.0

/**
 * The authorization server a registered client's credentials belong to. MCP authorization
 * (2026-07-28, *Authorization Server Binding*): a client never reuses credentials with another one.
 */

import { sameUrlIdentifier } from "./oauth-discovery.ts";

/**
 * The server credentials were entered for. Two facts, because neither names it alone: endpoints may
 * sit on another host than their issuer, several issuers may share a host, and an auth may declare
 * endpoints without an issuer. `null`: unknown when the credentials were saved.
 */
export interface ClientServer {
  issuer: string | null;
  /** The origin of the token endpoint: where the secret goes. */
  tokenOrigin: string | null;
}

/** The refusal of credentials entered for another server: an API `code`, a stored refresh error. */
export const CLIENT_SERVER_CHANGED = "oauth_client_server_changed";

/** An authorization server as an auth names it: its declared issuer, its resolved token endpoint. */
export interface NamedServer {
  issuer?: string | undefined;
  tokenEndpoint?: string | undefined;
}

export function clientServerOf(server: NamedServer): ClientServer {
  return {
    issuer: server.issuer ?? null,
    tokenOrigin: originOf(server.tokenEndpoint),
  };
}

/**
 * Whether `server` is the one the client's credentials were entered for. `undefined`: none was
 * recorded, so nothing is refused. Otherwise no fact known on both sides may differ, and at least
 * one must be known on both.
 */
export function servesClient(
  registeredAt: ClientServer | undefined,
  server: NamedServer & { tokenEndpoint: string },
): boolean {
  if (registeredAt === undefined) return true;
  const current = clientServerOf(server);
  // No origin to send a secret to.
  if (current.tokenOrigin === null) return false;
  const sameIssuer = sameIssuerOf(registeredAt, current);
  const sameOrigin =
    registeredAt.tokenOrigin === null ? null : registeredAt.tokenOrigin === current.tokenOrigin;
  return sameIssuer !== false && sameOrigin !== false && (sameIssuer ?? sameOrigin ?? false);
}

/**
 * Whether an auth's declaration alone, its metadata not read, names another server than the one the
 * credentials were entered for: {@link servesClient} when it declares its token endpoint, else the
 * issuers, when both are known. `false` is no promise: a server only its metadata tells apart is
 * found by {@link servesClient}, before a request.
 */
export function declaresAnotherServer(registeredAt: ClientServer, declared: NamedServer): boolean {
  const { issuer, tokenEndpoint } = declared;
  if (tokenEndpoint !== undefined) return !servesClient(registeredAt, { issuer, tokenEndpoint });
  return sameIssuerOf(registeredAt, clientServerOf(declared)) === false;
}

/** `null` when either side has no known issuer. */
function sameIssuerOf(a: ClientServer, b: ClientServer): boolean | null {
  return a.issuer === null || b.issuer === null ? null : sameUrlIdentifier(a.issuer, b.issuer);
}

function originOf(url: string | undefined): string | null {
  const origin = url === undefined ? undefined : URL.parse(url)?.origin;
  // An opaque origin serializes to "null": two of them are never the same server.
  return origin === undefined || origin === "null" ? null : origin;
}

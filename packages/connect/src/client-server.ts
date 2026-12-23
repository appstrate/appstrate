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
  const sameIssuer =
    registeredAt.issuer === null || current.issuer === null
      ? null
      : sameUrlIdentifier(registeredAt.issuer, current.issuer);
  const sameOrigin =
    registeredAt.tokenOrigin === null ? null : registeredAt.tokenOrigin === current.tokenOrigin;
  return sameIssuer !== false && sameOrigin !== false && (sameIssuer ?? sameOrigin ?? false);
}

function originOf(url: string | undefined): string | null {
  const origin = url === undefined ? undefined : URL.parse(url)?.origin;
  // An opaque origin serializes to "null": two of them are never the same server.
  return origin === undefined || origin === "null" ? null : origin;
}

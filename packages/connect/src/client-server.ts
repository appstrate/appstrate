// SPDX-License-Identifier: Apache-2.0

import { sameUrlIdentifier } from "./oauth-discovery.ts";

/**
 * The authorization server a registered client's credentials were entered for: a client never
 * reuses them with another one (MCP authorization 2026-07-28, *Authorization Server Binding*).
 */
export interface ClientServer {
  issuer: string | null;
  tokenOrigin: string;
}

/** An authorization server as an auth names it. */
export interface NamedServer {
  issuer?: string | undefined;
  tokenEndpoint?: string | undefined;
}

/** `null` without a token endpoint that has an origin. */
export function clientServerOf({ issuer, tokenEndpoint }: NamedServer): ClientServer | null {
  const origin = tokenEndpoint === undefined ? undefined : URL.parse(tokenEndpoint)?.origin;
  // An opaque origin serializes to "null": two of them are never the same server.
  if (origin === undefined || origin === "null") return null;
  return { issuer: issuer ?? null, tokenOrigin: origin };
}

/**
 * Whether `server` is the one recorded for the client, if any: the same token endpoint origin,
 * unless `server` leaves it to discovery, and issuers not different when both are known.
 */
export function servesClient(
  registeredAt: ClientServer | null | undefined,
  server: NamedServer,
): boolean {
  if (!registeredAt) return true;
  if (
    server.tokenEndpoint !== undefined &&
    clientServerOf(server)?.tokenOrigin !== registeredAt.tokenOrigin
  ) {
    return false;
  }
  return (
    registeredAt.issuer === null ||
    server.issuer === undefined ||
    sameUrlIdentifier(registeredAt.issuer, server.issuer)
  );
}

// SPDX-License-Identifier: Apache-2.0

/**
 * One table for an auth's OAuth clients, merged from the two API lists. A new connection's client
 * is the space's flagged one, else the org's (`pickDefault`); a platform client is only ever used
 * once adopted, as a client of one of those two levels. The SPACE list holds the space's clients
 * (plus the inherited one in use); the ORG list the org's; each marks its tier's default. Shown
 * separately the two repeat each other under two "default" columns that mean different things.
 */

import type { IntegrationClient } from "../hooks/use-integrations";

/** The two routes own the same published edit-modal parameter; only an integration scopes its value by auth. */
export const EDIT_OAUTH_CLIENT_PARAM = "editOauthClient";

export function integrationClientModalValue(authKey: string, clientRef: string): string {
  return `${authKey}:${clientRef}`;
}

export function integrationClientModalRef(authKey: string, value: string | null): string | null {
  if (!value) return null;
  // A client reference is a generated id; the auth key may contain a colon.
  const boundary = value.lastIndexOf(":");
  return boundary >= 0 && value.slice(0, boundary) === authKey ? value.slice(boundary + 1) : null;
}

export type ClientLevel = IntegrationClient["source"];

export interface ClientRow {
  client: IntegrationClient;
  level: ClientLevel;
  usedHere: boolean;
  orgDefault: boolean;
  /** The space may choose it. */
  inSpaceList: boolean;
  /** An org admin may choose it. */
  inOrgList: boolean;
}

const LEVEL_ORDER: Record<ClientLevel, number> = { space: 0, org: 1 };

/** Space, then org; server order within a level. `orgClients` is undefined when the caller may not read the org tier. */
export function mergeClientTiers(
  spaceClients: readonly IntegrationClient[],
  orgClients: readonly IntegrationClient[] | undefined,
): ClientRow[] {
  const rows = new Map<string, ClientRow>();
  for (const client of spaceClients) {
    rows.set(client.client_ref, {
      client,
      level: client.source,
      usedHere: client.is_default,
      orgDefault: false,
      inSpaceList: true,
      inOrgList: false,
    });
  }
  for (const client of orgClients ?? []) {
    const row = rows.get(client.client_ref);
    if (row) {
      row.inOrgList = true;
      row.orgDefault = client.is_default;
    } else {
      rows.set(client.client_ref, {
        client,
        level: client.source,
        usedHere: false,
        orgDefault: client.is_default,
        inSpaceList: false,
        inOrgList: true,
      });
    }
  }
  return [...rows.values()].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
}

/**
 * The name a client is shown under: its `client_id`, or for an adopted platform client the
 * platform's name for it (its `client_id` is an opaque fingerprint, empty once unavailable).
 */
export function clientDisplayName(client: IntegrationClient): string {
  return client.system_client_ref ?? client.client_id;
}

export type OAuthClientCreateInput =
  | { source: "platform"; systemClientRef: string }
  | {
      source: "own";
      clientId: string;
      clientSecret: string;
      publicClient: boolean;
      redirectUri: string;
    };

/**
 * The body of the registration request. Adopting a platform client sends its reference and nothing
 * else (the server refuses any other field); own credentials send a secret, or declare the client
 * public and send none, never a blank the server would have to interpret.
 */
export function oauthClientCreateBody(input: OAuthClientCreateInput) {
  if (input.source === "platform") return { system_client_ref: input.systemClientRef };
  const common = {
    client_id: input.clientId,
    ...(input.publicClient ? { token_endpoint_auth_method: "none" as const } : {}),
    ...(input.redirectUri ? { redirect_uri: input.redirectUri } : {}),
  };
  return input.publicClient ? common : { ...common, client_secret: input.clientSecret };
}

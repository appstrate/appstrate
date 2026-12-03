// SPDX-License-Identifier: Apache-2.0

/**
 * One table for an auth's OAuth clients, merged from the two API lists. A new connection uses the
 * space's flagged client, else the org's (`pickDefault`); an adopted platform client is a client of
 * one of those two levels. The SPACE list holds the space's clients plus the inherited one in use;
 * the ORG list the org's; each marks its tier's default. Shown separately the two repeat each other
 * under two "default" columns that mean different things.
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
  /**
   * The connections it minted that serve the level its actions act on: the org list's count when
   * the caller reads it (an org client is deleted there, in every space), else the space's.
   */
  connectionCount: number;
}

/**
 * Space, then org; within a level, the order the server lists them in (creation), never the
 * default: choosing a default moves no row. The space list leads with the org default it
 * inherits, so the org rows take the org list's order when the caller reads it.
 * `orgClients` is undefined when the caller may not read the org tier.
 */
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
      connectionCount: client.connection_count,
    });
  }
  for (const client of orgClients ?? []) {
    const row = rows.get(client.client_ref);
    if (row) {
      row.inOrgList = true;
      row.orgDefault = client.is_default;
      row.connectionCount = client.connection_count;
    } else {
      rows.set(client.client_ref, {
        client,
        level: client.source,
        usedHere: false,
        orgDefault: client.is_default,
        inSpaceList: false,
        inOrgList: true,
        connectionCount: client.connection_count,
      });
    }
  }
  const spaceLevel = spaceClients.filter((c) => c.source === "space");
  const orgLevel = orgClients ?? spaceClients.filter((c) => c.source === "org");
  const position = new Map([...spaceLevel, ...orgLevel].map((c, i) => [c.client_ref, i]));
  return [...rows.values()].sort(
    (a, b) => position.get(a.client.client_ref)! - position.get(b.client.client_ref)!,
  );
}

/**
 * The name a client is shown under: its `client_id`, or for an adopted platform client the
 * platform's name for it (its `client_id` is an opaque fingerprint, empty once unavailable).
 */
export function clientDisplayName(client: IntegrationClient): string {
  return client.system_client_ref ?? client.client_id;
}

/** Whose OAuth application a registration uses: one the platform provides, or the admin's own. */
export type ClientOrigin = "platform" | "own";

/**
 * The platform clients a registration at `tier` may still adopt: the server refuses one the tier
 * already holds (`system_client_already_adopted`), so it is not offered.
 */
export function adoptableSystemClientRefs(
  offeredRefs: readonly string[],
  clients: readonly IntegrationClient[],
  tier: ClientLevel,
): string[] {
  const adopted = new Set(
    clients
      .filter((c) => c.source === tier && c.system_client_ref !== null)
      .map((c) => c.system_client_ref),
  );
  return offeredRefs.filter((ref) => !adopted.has(ref));
}

/** A registration offers the platform choice when there is something to adopt; an edit never does. */
export function initialClientOrigin(
  mode: "create" | "edit",
  adoptableRefs: readonly string[],
): ClientOrigin {
  return mode === "create" && adoptableRefs.length > 0 ? "platform" : "own";
}

export interface OAuthClientFormInput {
  mode: "create" | "edit";
  adoptableRefs: readonly string[];
  origin: ClientOrigin;
  systemClientRef: string;
  clientId: string;
  clientSecret: string;
  publicClient: boolean;
}

/** What the registration form shows and allows, from what the admin has entered so far. */
export function oauthClientFormState(input: OAuthClientFormInput) {
  const offered = input.mode === "create" && input.adoptableRefs.length > 0;
  const adopting = offered && input.origin === "platform";
  return {
    offered,
    adopting,
    // The API refuses a registration with neither a secret nor a public declaration; an edit keeps the stored one.
    secretMissing:
      input.mode === "create" && !adopting && !input.publicClient && input.clientSecret === "",
    submitDisabled: adopting ? input.systemClientRef === "" : input.clientId.trim() === "",
  };
}

export type OAuthClientCreateInput =
  | { origin: "platform"; systemClientRef: string }
  | {
      origin: "own";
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
  if (input.origin === "platform") return { system_client_ref: input.systemClientRef };
  const common = {
    client_id: input.clientId,
    ...(input.publicClient ? { token_endpoint_auth_method: "none" as const } : {}),
    ...(input.redirectUri ? { redirect_uri: input.redirectUri } : {}),
  };
  return input.publicClient ? common : { ...common, client_secret: input.clientSecret };
}

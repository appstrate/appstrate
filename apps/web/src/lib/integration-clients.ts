// SPDX-License-Identifier: Apache-2.0

/**
 * One table for an auth's OAuth clients, merged from the two API lists. A new connection uses the
 * space's choice, else the org default; an adopted platform client is a client of one of those two
 * levels. The SPACE list holds the space's clients plus the org's usable in it, its `default` the
 * effective one; the ORG list the org's, `default_in_space_ids` naming the spaces that chose each.
 * Both name the org default (`org_default_ref`). Shown separately the two repeat each other.
 */

import type { TFunction } from "i18next";
import type {
  IntegrationClient,
  IntegrationClientDefault,
  IntegrationClientList,
} from "../hooks/use-integrations";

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
  /** The working space chose it itself. */
  spaceChoice: boolean;
  /** It is the organization default (read from the org list, else from what the space inherits). */
  orgDefault: boolean;
  /** The spaces that chose it, as the org list reads them; empty when the caller cannot read it. */
  defaultSpaceIds: readonly string[];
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

/** The client a list's tier connects through by default, when it lists it. */
export function defaultClient(
  list: IntegrationClientList | undefined,
): IntegrationClient | undefined {
  const ref = list?.default?.client_ref;
  return ref ? list.clients.find((client) => client.client_ref === ref) : undefined;
}

/**
 * One row per client, in creation order across both levels: neither choosing a default nor
 * sharing a space client with the organization (which keeps its creation date) moves a row.
 * `orgClients` is undefined when the caller may not read the org tier.
 */
export function mergeClientTiers(
  spaceClients: readonly IntegrationClient[],
  orgClients: readonly IntegrationClient[] | undefined,
  defaults: Pick<IntegrationClientList, "default" | "org_default_ref"> = {
    default: null,
    org_default_ref: null,
  },
): ClientRow[] {
  const spaceChoiceRef = defaults.default?.inherited ? null : defaults.default?.client_ref;
  const rows = new Map<string, ClientRow>();
  for (const client of spaceClients) {
    rows.set(client.client_ref, {
      client,
      level: client.source,
      spaceChoice: client.client_ref === spaceChoiceRef,
      orgDefault: client.client_ref === defaults.org_default_ref,
      defaultSpaceIds: [],
      inSpaceList: true,
      inOrgList: false,
      connectionCount: client.connection_count,
    });
  }
  for (const client of orgClients ?? []) {
    const row = rows.get(client.client_ref);
    if (row) {
      row.inOrgList = true;
      row.defaultSpaceIds = client.default_in_space_ids ?? [];
      row.connectionCount = client.connection_count;
    } else {
      rows.set(client.client_ref, {
        client,
        level: client.source,
        spaceChoice: false,
        orgDefault: client.client_ref === defaults.org_default_ref,
        defaultSpaceIds: client.default_in_space_ids ?? [],
        inSpaceList: false,
        inOrgList: true,
        connectionCount: client.connection_count,
      });
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.client.createdAt.localeCompare(b.client.createdAt) ||
      a.client.client_ref.localeCompare(b.client.client_ref),
  );
}

export type DefaultBadge = { kind: "org" } | { kind: "space"; spaceId: string; working: boolean };

/**
 * Where a client is the default: « Organisation » when it is the org default, then each space that
 * chose it, the working space first. Without the org list only the working space's own choice and
 * the org default it inherits are known.
 */
export function defaultBadges(row: ClientRow, workingSpaceId: string | null): DefaultBadge[] {
  const chosen = new Set(row.defaultSpaceIds);
  if (row.spaceChoice && workingSpaceId) chosen.add(workingSpaceId);
  const spaceIds = [...chosen].sort(
    (a, b) => Number(b === workingSpaceId) - Number(a === workingSpaceId),
  );
  return [
    ...(row.orgDefault ? [{ kind: "org" } as const] : []),
    ...spaceIds.map((spaceId) => ({
      kind: "space" as const,
      spaceId,
      working: spaceId === workingSpaceId,
    })),
  ];
}

/** A client a default may be: registered by hand or adopted from the platform, and still served. */
function mayBeDefault({ client }: ClientRow): boolean {
  return !client.auto_provisioned && client.available;
}

export interface DefaultClientChoice {
  clientRef: string;
  name: string;
  level: ClientLevel;
}

function choiceOf({ client, level }: ClientRow): DefaultClientChoice {
  return { clientRef: client.client_ref, name: clientDisplayName(client), level };
}

/** The clients the working space may choose as its default: every usable one, in table order. */
export function spaceDefaultChoices(rows: readonly ClientRow[]): DefaultClientChoice[] {
  return rows.filter((row) => row.inSpaceList && mayBeDefault(row)).map(choiceOf);
}

/** A usable client of the working space's own, other than `except`. */
function hasOwnUsableClient(rows: readonly ClientRow[], except?: ClientRow): boolean {
  return rows.some(
    (row) => row !== except && row.level === "space" && row.inSpaceList && mayBeDefault(row),
  );
}

/**
 * The server refuses « inherit » (`oauth_client_default_missing`) while the org has no default and
 * the space has a usable client of its own.
 */
export function inheritRefused(rows: readonly ClientRow[]): boolean {
  return !rows.some((row) => row.orgDefault) && hasOwnUsableClient(rows);
}

/** The clients the organization may choose as its default, in table order. */
export function orgDefaultChoices(rows: readonly ClientRow[]): DefaultClientChoice[] {
  return rows.filter((row) => row.inOrgList && mayBeDefault(row)).map(choiceOf);
}

/** The value of the space field's « inherit » option; never sent, see {@link spaceDefaultBody}. */
export const INHERIT_ORG_DEFAULT = "__inherit__";

/** The space field's value: its own choice, else « inherit ». */
export function spaceDefaultValue(spaceDefault: IntegrationClientDefault): string {
  return spaceDefault && !spaceDefault.inherited ? spaceDefault.client_ref : INHERIT_ORG_DEFAULT;
}

/** The request body for the space field's value: « inherit » is `null`, never the sentinel. */
export function spaceDefaultBody(value: string): { client_ref: string | null } {
  return { client_ref: value === INHERIT_ORG_DEFAULT ? null : value };
}

/** The name the « inherit » option shows: the org default's, `null` when the org has none. */
export function inheritedOrgDefaultName(rows: readonly ClientRow[]): string | null {
  const orgDefault = rows.find((row) => row.orgDefault);
  return orgDefault ? clientDisplayName(orgDefault.client) : null;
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

/**
 * The org default the server refuses to delete (`default_client_in_use`): only while the org list
 * is read and another manual org client could take its place.
 */
export function lockedOrgDefaultRef(rows: readonly ClientRow[]): string | null {
  const org = rows.filter((row) => row.inOrgList && !row.client.auto_provisioned);
  const current = org.find((row) => row.orgDefault);
  return current && org.length > 1 ? current.client.client_ref : null;
}

/**
 * The working space's choice the server refuses to delete (`default_client_in_use`): while the org
 * has no default to fall back to and another usable client of the space's own could replace it.
 */
export function lockedSpaceChoiceRef(rows: readonly ClientRow[]): string | null {
  const current = rows.find((row) => row.spaceChoice);
  if (!current || rows.some((row) => row.orgDefault)) return null;
  return hasOwnUsableClient(rows, current) ? current.client.client_ref : null;
}

/** A client as a choice names it: « name · Organisation » or « name · Espace ». */
export function clientChoiceLabel(
  choice: Pick<DefaultClientChoice, "name" | "level">,
  t: TFunction<"settings">,
): string {
  return `${choice.name} · ${t(choice.level === "org" ? "source.org" : "source.space")}`;
}

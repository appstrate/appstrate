// SPDX-License-Identifier: Apache-2.0

/**
 * One table for an auth's OAuth clients. The SPACE list holds the clients reaching the working
 * space; the ORG list (`org-integrations:configure`) every client of the organization.
 */

import type {
  IntegrationClient,
  IntegrationClientDefault,
  IntegrationClientList,
} from "../hooks/use-integrations";
import { hasOrgAxis, type ReachAccess } from "./reach-axes";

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

export interface ClientRow {
  client: IntegrationClient;
  /** It reaches the working space (the space list lists it). */
  reachesHere: boolean;
  /** The working space chose it itself. */
  spaceChoice: boolean;
  /** It is the organization default. */
  orgDefault: boolean;
  /** The spaces that chose it, from the org list's `overrides`; empty when the caller cannot read it. */
  defaultSpaceIds: readonly string[];
}

const listed = (list: IntegrationClientList, ref: string | undefined) =>
  ref ? list.clients.find((client) => client.client_ref === ref) : undefined;

/** The client a list's level connects through by default, when it lists it. */
export function defaultClient(
  list: IntegrationClientList | undefined,
): IntegrationClient | undefined {
  return list && listed(list, list.default?.client_ref);
}

/** The client a space without its own choice connects through (`automatic`), when it lists it. */
export function automaticClient(
  list: IntegrationClientList | undefined,
): IntegrationClient | undefined {
  return list && listed(list, list.automatic?.client_ref);
}

/**
 * One row per client, in creation order. `orgList` is undefined without the permission; the space
 * list in « Tous les espaces ». While the organization enforces its default, the choices the spaces
 * stored apply nowhere, so no row is a space's default.
 */
export function clientRows(
  spaceList: IntegrationClientList | undefined,
  orgList: IntegrationClientList | undefined,
): ClientRow[] {
  const here = new Set((spaceList?.clients ?? []).map((client) => client.client_ref));
  const spaceChoiceRef = spaceList?.default?.inherited ? null : spaceList?.default?.client_ref;
  const orgDefaultRef = (orgList ?? spaceList)?.org_default_ref ?? null;
  const enforced = (orgList ?? spaceList)?.default_enforced ?? false;
  const choices = enforced ? [] : (orgList?.overrides ?? []);
  const rows = new Map<string, ClientRow>();
  for (const client of [...(orgList?.clients ?? []), ...(spaceList?.clients ?? [])]) {
    if (rows.has(client.client_ref)) continue;
    rows.set(client.client_ref, {
      client,
      reachesHere: here.has(client.client_ref),
      spaceChoice: client.client_ref === spaceChoiceRef,
      orgDefault: client.client_ref === orgDefaultRef,
      defaultSpaceIds: choices
        .filter((space) => space.value === client.client_ref)
        .map((space) => space.id),
    });
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.client.createdAt.localeCompare(b.client.createdAt) ||
      a.client.client_ref.localeCompare(b.client.client_ref),
  );
}

/**
 * What enforcing the organization default sets aside, from its list: the spaces whose own choice
 * names another client, and the connections another registered client minted.
 */
export function enforcementImpact(orgList: IntegrationClientList): {
  spaces: number;
  connections: number;
} {
  const other = (ref: string) => ref !== orgList.org_default_ref;
  return {
    spaces: (orgList.overrides ?? []).filter((space) => other(space.value)).length,
    connections: orgList.clients
      .filter((client) => !client.auto_provisioned && other(client.client_ref))
      .reduce((sum, client) => sum + client.connection_count, 0),
  };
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

// ─────────────────────────────────────────────
// Access
// ─────────────────────────────────────────────

/** The access of a client registered for the whole organization. */
export const WHOLE_ORGANIZATION_ACCESS: ReachAccess = {
  all_team_spaces: true,
  space_ids: [],
};

/**
 * The access the dialog asks for, normalised: never the integration's home (always reached),
 * once each, and none at all under the team axis, which covers every team space.
 */
export function normalizeClientAccess(
  access: ReachAccess,
  homeSpaceId: string | null,
): ReachAccess {
  const chosen = access.all_team_spaces ? [] : access.space_ids;
  return {
    all_team_spaces: access.all_team_spaces,
    space_ids: [...new Set(chosen)].filter((id) => id !== homeSpaceId),
  };
}

// ─────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────

/** A client a default may be: registered by hand or adopted from the platform, and still served. */
function mayBeDefault({ client }: ClientRow): boolean {
  return !client.auto_provisioned && client.available;
}

export interface DefaultClientChoice {
  clientRef: string;
  name: string;
  /** It reaches every space: a connection it mints serves wherever it is shared. */
  everywhere: boolean;
}

function choiceOf({ client }: ClientRow): DefaultClientChoice {
  return {
    clientRef: client.client_ref,
    name: clientDisplayName(client),
    everywhere: hasOrgAxis(client.access),
  };
}

/** The clients the working space may choose as its default: every usable one reaching it. */
export function spaceDefaultChoices(rows: readonly ClientRow[]): DefaultClientChoice[] {
  return rows.filter((row) => row.reachesHere && mayBeDefault(row)).map(choiceOf);
}

/** The clients the organization may choose as its default: those reaching every space. */
export function orgDefaultChoices(rows: readonly ClientRow[]): DefaultClientChoice[] {
  return rows.filter((row) => hasOrgAxis(row.client.access) && mayBeDefault(row)).map(choiceOf);
}

/** The value of the space field's « Automatique » option; never sent, see {@link spaceDefaultBody}. */
export const AUTOMATIC_CLIENT = "__automatic__";

/** The space field's value: its own choice, else « Automatique ». */
export function spaceDefaultValue(spaceDefault: IntegrationClientDefault): string {
  return spaceDefault && !spaceDefault.inherited ? spaceDefault.client_ref : AUTOMATIC_CLIENT;
}

/** The request body for the space field's value: « Automatique » is `null`, never the sentinel. */
export function spaceDefaultBody(value: string): { client_ref: string | null } {
  return { client_ref: value === AUTOMATIC_CLIENT ? null : value };
}

/**
 * The name a client is shown under: its `client_id`, or for an adopted platform client the
 * platform's name for it (its `client_id` is null).
 */
export function clientDisplayName(client: IntegrationClient): string {
  return client.system_client_ref ?? client.client_id ?? "";
}

/** Whose OAuth application a registration uses: one the platform provides, or the admin's own. */
export type ClientOrigin = "platform" | "own";

/** The platform clients a registration may still adopt: the organization adopts each once. */
export function adoptableSystemClientRefs(
  offeredRefs: readonly string[],
  clients: readonly IntegrationClient[],
): string[] {
  const adopted = new Set(clients.map((c) => c.system_client_ref));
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
  /** The edited client's credentials were saved for another authorization server. */
  serverChanged: boolean;
}

/** What the registration form shows and allows, from what the admin has entered so far. */
export function oauthClientFormState(input: OAuthClientFormInput) {
  const offered = input.mode === "create" && input.adoptableRefs.length > 0;
  const adopting = offered && input.origin === "platform";
  return {
    offered,
    adopting,
    // The API refuses a registration with neither a secret nor a public declaration. An edit keeps
    // the stored one, except after a server change: only a secret sent again lifts the mark.
    secretMissing:
      (input.mode === "create" || input.serverChanged) &&
      !adopting &&
      !input.publicClient &&
      input.clientSecret === "",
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
export function oauthClientCreateBody(input: OAuthClientCreateInput, access?: ReachAccess) {
  const reach = access ? { access } : {};
  if (input.origin === "platform") return { system_client_ref: input.systemClientRef, ...reach };
  const common = {
    client_id: input.clientId,
    ...(input.publicClient ? { token_endpoint_auth_method: "none" as const } : {}),
    ...(input.redirectUri ? { redirect_uri: input.redirectUri } : {}),
    ...reach,
  };
  return input.publicClient ? common : { ...common, client_secret: input.clientSecret };
}

/**
 * An untouched secret is omitted (`""` clears it). A public client's declaration saves its
 * credentials for the server the integration names now, so an edit of its redirect URI alone leaves
 * it out, unless its server changed: the dialog then asks for that save.
 */
export function oauthClientUpdateBody(
  existing: Pick<
    IntegrationClient,
    "token_endpoint_auth_method" | "redirect_uri" | "server_changed"
  >,
  input: { clientSecret: string; publicClient: boolean; redirectUri: string },
) {
  const redirect_uri = input.redirectUri || null;
  if (!input.publicClient) {
    return { redirect_uri, ...(input.clientSecret ? { client_secret: input.clientSecret } : {}) };
  }
  const redirectOnly =
    existing.token_endpoint_auth_method === "none" &&
    !existing.server_changed &&
    redirect_uri !== existing.redirect_uri;
  return redirectOnly
    ? { redirect_uri }
    : { redirect_uri, token_endpoint_auth_method: "none" as const, client_secret: "" };
}

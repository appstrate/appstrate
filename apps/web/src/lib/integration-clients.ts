// SPDX-License-Identifier: Apache-2.0

/**
 * One table for an auth's OAuth clients. A client lives in a space (its home) and reaches, beyond
 * it, the personal spaces (`personal_spaces`) and the team spaces (`all_team_spaces`, else the
 * chosen `space_ids`). The SPACE list holds the clients reaching the working space, its `default`
 * the effective one; the ORG list (read with `org-integrations:configure`) every client of the
 * organization, `default_in_space_ids` naming the spaces that chose each. Both name the org default
 * (`org_default_ref`), which reaches every space. What the caller may do to a row is its `actions`.
 */

import { reachSummary, sameAxes, type ReachSummary } from "./reach-summary";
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

export interface ClientRow {
  client: IntegrationClient;
  /** It reaches the working space (the space list lists it). */
  reachesHere: boolean;
  /** The working space chose it itself. */
  spaceChoice: boolean;
  /** It is the organization default. */
  orgDefault: boolean;
  /** The spaces that chose it, as the org list reads them; empty when the caller cannot read it. */
  defaultSpaceIds: readonly string[];
}

/** The client a list's level connects through by default, when it lists it. */
export function defaultClient(
  list: IntegrationClientList | undefined,
): IntegrationClient | undefined {
  const ref = list?.default?.client_ref;
  return ref ? list.clients.find((client) => client.client_ref === ref) : undefined;
}

/**
 * One row per client, in creation order: neither choosing a default nor changing an access moves a
 * row. `orgList` is undefined when the caller may not read the organization's list; the space list
 * is undefined in « Tous les espaces », where no space is the working one.
 */
export function clientRows(
  spaceList: IntegrationClientList | undefined,
  orgList: IntegrationClientList | undefined,
): ClientRow[] {
  const here = new Set((spaceList?.clients ?? []).map((client) => client.client_ref));
  const spaceChoiceRef = spaceList?.default?.inherited ? null : spaceList?.default?.client_ref;
  const orgDefaultRef = (orgList ?? spaceList)?.org_default_ref ?? null;
  const rows = new Map<string, ClientRow>();
  for (const client of [...(orgList?.clients ?? []), ...(spaceList?.clients ?? [])]) {
    if (rows.has(client.client_ref)) continue;
    rows.set(client.client_ref, {
      client,
      reachesHere: here.has(client.client_ref),
      spaceChoice: client.client_ref === spaceChoiceRef,
      orgDefault: client.client_ref === orgDefaultRef,
      defaultSpaceIds: client.default_in_space_ids ?? [],
    });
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

// ─────────────────────────────────────────────
// Access
// ─────────────────────────────────────────────

/** The two axes of a client's access: `PUT .../access`'s body, and the optional `access` of a registration. */
export interface ClientAxes {
  personal_spaces: "none" | "all";
  all_team_spaces: boolean;
}

/** A client's access as the dialog edits it: the axes, and the team spaces chosen one by one. */
export interface ClientAccess extends ClientAxes {
  space_ids: string[];
}

/** The access of a client registered for the whole organization: every space, present and future. */
export const WHOLE_ORGANIZATION_ACCESS: ClientAxes = {
  personal_spaces: "all",
  all_team_spaces: true,
};

export function clientAccessOf(client: IntegrationClient): ClientAccess {
  return {
    personal_spaces: client.personal_spaces,
    all_team_spaces: client.all_team_spaces,
    space_ids: [...client.space_ids],
  };
}

/** It reaches every space of the organization, present and future: what an org default must. */
export function reachesEverySpace(
  access: Pick<ClientAccess, "personal_spaces" | "all_team_spaces">,
) {
  return access.personal_spaces === "all" && access.all_team_spaces;
}

/**
 * The access the dialog asks for, normalised: chosen spaces only without the team axis (every team
 * space is reached then), never the home, sorted and once each.
 */
export function normalizeClientAccess(access: ClientAccess, homeSpaceId: string): ClientAccess {
  return {
    personal_spaces: access.personal_spaces,
    all_team_spaces: access.all_team_spaces,
    space_ids: access.all_team_spaces
      ? []
      : [...new Set(access.space_ids)].filter((id) => id !== homeSpaceId).sort(),
  };
}

/** One request of an access change: the axes (`PUT …/access`), or one chosen team space (`PUT`/`DELETE …/shares/{spaceId}`). */
export type ClientAccessRequest =
  | { kind: "axes"; body: ClientAxes }
  | { kind: "add"; spaceId: string }
  | { kind: "remove"; spaceId: string };

/**
 * The requests that move a client from `current` to `next` (both normalised), in the order they
 * are sent. The axes go first when they differ; leaving the team axis keeps every team space the
 * client reached as a chosen space (`teamSpaceIds`, the home aside, are those), so the spaces
 * `next` does not tick are then removed one by one. With the team axis on in `next`, no space is
 * named: every one is reached.
 */
export function clientAccessRequests(
  current: ClientAccess,
  next: ClientAccess,
  teamSpaceIds: readonly string[],
): ClientAccessRequest[] {
  const requests: ClientAccessRequest[] = [];
  if (!sameAxes(current, next)) {
    requests.push({
      kind: "axes",
      body: { personal_spaces: next.personal_spaces, all_team_spaces: next.all_team_spaces },
    });
  }
  if (next.all_team_spaces) return requests;
  const afterAxes = current.all_team_spaces ? teamSpaceIds : current.space_ids;
  for (const spaceId of next.space_ids) {
    if (!afterAxes.includes(spaceId)) requests.push({ kind: "add", spaceId });
  }
  for (const spaceId of afterAxes) {
    if (!next.space_ids.includes(spaceId)) requests.push({ kind: "remove", spaceId });
  }
  return requests;
}

/**
 * Whether the change leaves spaces the client reached, so its connections stop serving there: the
 * personal spaces no longer all reached, or a team space removed. Leaving the team axis alone
 * leaves none, since every team space stays chosen until `requests` removes it.
 */
export function accessNarrows(
  current: ClientAxes,
  next: ClientAxes,
  requests: readonly ClientAccessRequest[],
): boolean {
  if (current.personal_spaces === "all" && next.personal_spaces !== "all") return true;
  return requests.some((request) => request.kind === "remove");
}

/** How the « Accès » column sums a client up: the one rule of `reach-summary`. */
export function clientReachSummary(client: IntegrationClient): ReachSummary {
  return reachSummary(client, client.space_ids, client.home_space_id);
}

/**
 * What the dialog's list shows of one team space: ticked when chosen, and locked from what is
 * STORED, never from the draft: a space the client already serves is the governor's to remove (and
 * to put back); one it does not serve needs `integrations:configure` there.
 */
export function clientSpaceRow(
  stored: readonly string[],
  chosen: readonly string[],
  spaceId: string,
  governs: boolean,
): { checked: boolean; disabled: boolean } {
  return { checked: chosen.includes(spaceId), disabled: !stored.includes(spaceId) && !governs };
}

/** The team spaces the client serves one by one as stored: every one under the team axis. */
export function storedClientSpaceIds(
  current: ClientAccess,
  teamSpaceIds: readonly string[],
): readonly string[] {
  return current.all_team_spaces ? teamSpaceIds : current.space_ids;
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
    everywhere: reachesEverySpace(client),
  };
}

/** The clients the working space may choose as its default: every usable one reaching it. */
export function spaceDefaultChoices(rows: readonly ClientRow[]): DefaultClientChoice[] {
  return rows.filter((row) => row.reachesHere && mayBeDefault(row)).map(choiceOf);
}

/**
 * The server refuses « inherit » (`oauth_client_default_missing`) while the org has no default and
 * a usable client reaches the space.
 */
export function inheritRefused(rows: readonly ClientRow[]): boolean {
  return (
    !rows.some((row) => row.orgDefault) && rows.some((row) => row.reachesHere && mayBeDefault(row))
  );
}

/** The clients the organization may choose as its default: those reaching every space. */
export function orgDefaultChoices(rows: readonly ClientRow[]): DefaultClientChoice[] {
  return rows.filter((row) => reachesEverySpace(row.client) && mayBeDefault(row)).map(choiceOf);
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
 * platform's name for it (its `client_id` is null).
 */
export function clientDisplayName(client: IntegrationClient): string {
  return client.system_client_ref ?? client.client_id ?? "";
}

/** Whose OAuth application a registration uses: one the platform provides, or the admin's own. */
export type ClientOrigin = "platform" | "own";

/**
 * The platform clients a registration homed in `homeSpaceId` may still adopt: a space adopts each
 * once (`system_client_already_adopted`), so one it holds is not offered.
 */
export function adoptableSystemClientRefs(
  offeredRefs: readonly string[],
  clients: readonly IntegrationClient[],
  homeSpaceId: string | null,
): string[] {
  const adopted = new Set(
    clients
      .filter((c) => c.home_space_id === homeSpaceId && c.system_client_ref !== null)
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
export function oauthClientCreateBody(input: OAuthClientCreateInput, access?: ClientAxes) {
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
 * The org default the server refuses to delete or narrow (`default_client_in_use`): while another
 * manual client reaching every space could take its place.
 */
export function lockedOrgDefaultRef(rows: readonly ClientRow[]): string | null {
  const current = rows.find((row) => row.orgDefault);
  if (!current) return null;
  const other = rows.some(
    (row) => row !== current && !row.client.auto_provisioned && reachesEverySpace(row.client),
  );
  return other ? current.client.client_ref : null;
}

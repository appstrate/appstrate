// SPDX-License-Identifier: Apache-2.0

/**
 * One table for an auth's OAuth clients. The SPACE list holds the clients reaching the working
 * space; the ORG list (`org-integrations:configure`) every client of the organization.
 */

import { sameAxes } from "./reach-axes";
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

/** One row per client, in creation order. `orgList` is undefined without the permission; the space list in « Tous les espaces ». */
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

/** The access of a client registered for the whole organization. */
export const WHOLE_ORGANIZATION_ACCESS: ClientAxes = {
  personal_spaces: "all",
  all_team_spaces: true,
};

/** It reaches every space of the organization, present and future: what an org default must. */
export function reachesEverySpace(
  access: Pick<ClientAccess, "personal_spaces" | "all_team_spaces">,
) {
  return access.personal_spaces === "all" && access.all_team_spaces;
}

/** The access the dialog asks for, normalised: no chosen spaces under the team axis, never the home, sorted, once each. */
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
 * The requests that move a client from `current` to `next`, axes first. `stored` are the team
 * spaces it serves one by one (every one under the team axis); `next` names none under the team axis.
 */
export function clientAccessRequests(
  current: ClientAxes,
  next: ClientAccess,
  stored: readonly string[],
): ClientAccessRequest[] {
  const requests: ClientAccessRequest[] = [];
  if (!sameAxes(current, next)) {
    requests.push({
      kind: "axes",
      body: { personal_spaces: next.personal_spaces, all_team_spaces: next.all_team_spaces },
    });
  }
  if (next.all_team_spaces) return requests;
  for (const spaceId of next.space_ids) {
    if (!stored.includes(spaceId)) requests.push({ kind: "add", spaceId });
  }
  for (const spaceId of stored) {
    if (!next.space_ids.includes(spaceId)) requests.push({ kind: "remove", spaceId });
  }
  return requests;
}

/** Whether the change leaves spaces the client reached, so its connections stop serving there. */
export function accessNarrows(
  current: ClientAxes,
  next: ClientAxes,
  requests: readonly ClientAccessRequest[],
): boolean {
  if (current.personal_spaces === "all" && next.personal_spaces !== "all") return true;
  return requests.some((request) => request.kind === "remove");
}

/** The team spaces the client serves one by one as stored: every one under the team axis. */
export function storedClientSpaceIds(
  client: Pick<ClientAccess, "all_team_spaces" | "space_ids">,
  teamSpaceIds: readonly string[],
): readonly string[] {
  return client.all_team_spaces ? teamSpaceIds : client.space_ids;
}

/** An axis reaching beyond chosen spaces: every personal space or every team space. */
export function hasOrgAxis(axes: ClientAxes): boolean {
  return axes.personal_spaces === "all" || axes.all_team_spaces;
}

/**
 * Whether the caller may change any space of the client: whoever configures the organization,
 * once the stored or the drafted access has an organization axis (as the server's check does).
 */
export function orgUnlocksSpaces(
  configuresOrg: boolean,
  current: ClientAxes,
  next: ClientAxes,
): boolean {
  return configuresOrg && (hasOrgAxis(current) || hasOrgAxis(next));
}

/**
 * One row of the dialog's list: ticked from the draft, locked from what is STORED, never the
 * draft. A row not stored is the governor's of that space alone, unless the organization unlocks it.
 */
export function clientSpaceRow(
  stored: readonly string[],
  chosen: readonly string[],
  spaceId: string,
  governs: boolean,
  orgUnlocked: boolean,
): { checked: boolean; disabled: boolean } {
  return {
    checked: chosen.includes(spaceId),
    disabled: !stored.includes(spaceId) && !governs && !orgUnlocked,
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

/** The platform clients a registration homed in `homeSpaceId` may still adopt: a space adopts each once. */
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

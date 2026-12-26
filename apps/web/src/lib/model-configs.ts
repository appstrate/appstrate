// SPDX-License-Identifier: Apache-2.0

/**
 * Model configurations and their connections, read off the wire (pure). A **configuration** is a
 * provider family the organization set up: its label, a gateway's endpoint, its models, and who
 * provides its connection (`provided_by`). A **connection** is an API key or a subscription, the
 * organization's or a member's; those of the providing side serve its models. Every request body
 * the models pages send is built here, so a test pins its payload.
 */

import type { components, paths } from "../api/client";
import { ApiError } from "../api/errors";
import {
  groupModelsForPicker,
  preferSubscription,
  type PickerGroup,
} from "@appstrate/ui/components/model-picker-groups";
import type {
  ModelProviderCredentialInfo,
  ProviderRegistryEntry,
} from "../hooks/use-model-provider-credentials";
import type { OrgModelInfo } from "../hooks/use-models";

export type ModelConfigInfo = components["schemas"]["ModelConfig"];

/** A built-in model or a managed alias: the instance's, outside every configuration. */
export function isSystemModel(m: Pick<OrgModelInfo, "source" | "aliased">): boolean {
  return m.source === "built-in" || m.aliased;
}

/** The models of a configuration, switched-off ones included (the dialog lists them unticked). */
export function modelsOfConfig(models: readonly OrgModelInfo[], configId: string): OrgModelInfo[] {
  return models.filter((m) => m.config_id === configId && !isSystemModel(m));
}

/** The instance's own models: its last row. */
export function systemModels(models: readonly OrgModelInfo[]): OrgModelInfo[] {
  return models.filter(isSystemModel);
}

/**
 * A row's state, from the providing side's connections. Provided by each member: the caller's own
 * first, else `active` once a member's connection the caller reads (`personal`) is live.
 */
export type ConfigState = "active" | "connect" | "reconnect" | "suspended";

export function configState(
  config: Pick<ModelConfigInfo, "provided_by" | "org_connection" | "own_connection">,
  personal: readonly Pick<ModelProviderCredentialInfo, "needs_reconnection" | "suspended">[],
): ConfigState {
  if (config.provided_by === "organization") return orgState(config);
  const own = stateOf(config.own_connection);
  if (own) return own;
  return personal.some(inService) ? "active" : "connect";
}

/** A connection summary (`ModelConfigInfo.org_connection`) as a row state; `null` for none. */
function stateOf(connection: ModelConfigInfo["org_connection"]): ConfigState | null {
  if (connection === "active") return "active";
  if (connection === "suspended") return "suspended";
  return connection === "needs_reconnection" ? "reconnect" : null;
}

/** A connection that serves now: neither dead nor suspended. */
function inService(
  connection: Pick<ModelProviderCredentialInfo, "needs_reconnection" | "suspended">,
): boolean {
  return !connection.needs_reconnection && !connection.suspended;
}

/** The exhausted quota a connection still waits on: read against `now`, as its time may pass on screen. */
export function pendingQuota(
  { quota_exhausted: quota }: Pick<ModelProviderCredentialInfo, "quota_exhausted">,
  now: number,
): ModelProviderCredentialInfo["quota_exhausted"] {
  return quota && Date.parse(quota.until) > now ? quota : null;
}

/**
 * The place of each connection in service among its owner's, from 1: the one that serves, then
 * the ones tried when it stops: the server's `serving_rank`. An owner with a single connection in
 * service gets no place: nothing to order.
 */
export function servingPlaces(
  connections: readonly Pick<ModelProviderCredentialInfo, "id" | "owner_id" | "serving_rank">[],
): Map<string, number> {
  const byOwner = new Map<string | null, [string, number][]>();
  for (const { id, owner_id, serving_rank } of connections) {
    if (serving_rank === null) continue;
    byOwner.set(owner_id, [...(byOwner.get(owner_id) ?? []), [id, serving_rank]]);
  }
  const places = new Map<string, number>();
  for (const served of byOwner.values()) {
    if (served.length > 1) for (const [id, rank] of served) places.set(id, rank);
  }
  return places;
}

/** The organization's connections of a configuration, as a row state. */
function orgState(config: Pick<ModelConfigInfo, "org_connection">): ConfigState {
  return stateOf(config.org_connection) ?? "connect";
}

/** A configuration's connections the caller can read, the organization's apart from members'. */
export function connectionsOfConfig(
  credentials: readonly ModelProviderCredentialInfo[],
  configId: string,
): { org: ModelProviderCredentialInfo[]; personal: ModelProviderCredentialInfo[] } {
  const mine = credentials.filter((c) => c.config_id === configId);
  return {
    org: mine.filter((c) => c.owner_type === "org"),
    personal: mine.filter((c) => c.owner_type === "user"),
  };
}

/** An i18n key, with the count its plural forms read (`t(key, { count })`). */
interface CountedKey {
  key: string;
  count?: number;
}

/**
 * A collapsed row's summary of the providing side's connections. `orgCount` is `null` when the
 * caller cannot read them; a members' count shows only when the server gives it.
 */
export function connectionSummary(
  config: Pick<ModelConfigInfo, "provided_by" | "org_connection" | "personal_connection_count">,
  orgCount: number | null,
): CountedKey | null {
  if (config.provided_by === "members") {
    return config.personal_connection_count === null
      ? null
      : { key: "modelConfigs.summary.membersConnected", count: config.personal_connection_count };
  }
  if (config.org_connection === "none") return { key: "modelConfigs.summary.noOrgConnection" };
  if (orgCount === null || orgCount === 0) return { key: "modelConfigs.summary.orgConnection" };
  return { key: "modelConfigs.summary.orgConnections", count: orgCount };
}

/** Only subscriptions: the LLM proxy (remote runs, API keys) never serves through one. */
export function onlySubscriptions(org: readonly Pick<ModelProviderCredentialInfo, "authMode">[]) {
  return org.length > 0 && org.every((c) => c.authMode === "oauth2");
}

/** The dead connections a row's « Reconnecter » repairs, as their `allowed_actions` allow. */
export function repairableConnections<
  T extends Pick<
    ModelProviderCredentialInfo,
    "authMode" | "needs_reconnection" | "allowed_actions"
  >,
>(org: readonly T[]): T[] {
  return org.filter(
    (c) =>
      c.needs_reconnection &&
      c.allowed_actions.includes(c.authMode === "oauth2" ? "reconnect" : "edit"),
  );
}

/** A connection just made: a key can list the endpoint's models, a subscription never does. */
export interface MadeConnection {
  id: string;
  authMode: "api_key" | "oauth2";
}

/** A way to connect a configuration: who owns the connection, and which kind of secret. */
export interface ConnectChoice {
  owner: "org" | "user";
  provider: ProviderRegistryEntry;
}

/** The ways a connect step is opened with: never none. */
export type ConnectChoices = readonly [ConnectChoice, ...ConnectChoice[]];

export function hasChoices(choices: readonly ConnectChoice[]): choices is ConnectChoices {
  return choices.length > 0;
}

/**
 * The ways to connect a configuration that its connect step offers, on its providing side only:
 * the organization's (`can.org`), or the caller's own while they have none in it (`can.personal`,
 * `own`); one per kind of secret it accepts, in the server's order. Several are asked, never
 * picked for the caller (`ConnectSteps`, through `ConnectMethodBody`).
 */
export function connectChoices(
  config: Pick<ModelConfigInfo, "id" | "accepts" | "provided_by">,
  registry: readonly ProviderRegistryEntry[],
  can: { org: boolean; personal: boolean },
  own: readonly Pick<ModelProviderCredentialInfo, "config_id">[],
): ConnectChoice[] {
  const providers = config.accepts.flatMap((accepted) => {
    const provider = registry.find((p) => p.providerId === accepted.providerId);
    return provider ? [provider] : [];
  });
  const owner: ConnectChoice["owner"] | null =
    config.provided_by === "organization"
      ? can.org
        ? "org"
        : null
      : can.personal && !own.some((c) => c.config_id === config.id)
        ? "user"
        : null;
  return owner ? providers.map((provider) => ({ owner, provider })) : [];
}

type CreateConfigBody =
  paths["/api/model-configs"]["post"]["requestBody"]["content"]["application/json"];

/** `POST /api/model-configs`: the endpoint only for a gateway, the label only when typed. */
export function createConfigBody(input: {
  provider: Pick<ProviderRegistryEntry, "providerId" | "baseUrlOverridable">;
  label: string;
  baseUrl: string;
  providedBy: ModelConfigInfo["provided_by"];
}): CreateConfigBody {
  const label = input.label.trim();
  return {
    providerId: input.provider.providerId,
    ...(label ? { label } : {}),
    ...(input.provider.baseUrlOverridable ? { base_url: input.baseUrl.trim() } : {}),
    provided_by: input.providedBy,
  };
}

type CreateConnectionBody =
  paths["/api/model-provider-credentials"]["post"]["requestBody"]["content"]["application/json"];

/** `POST /api/model-provider-credentials`: an API key joining a configuration, owned as asked. */
export function connectionBody(input: {
  providerId: string;
  configId: string;
  apiKey: string;
  ownerType: "org" | "user";
}): CreateConnectionBody {
  return {
    providerId: input.providerId,
    api_key: input.apiKey.trim(),
    config_id: input.configId,
    owner_type: input.ownerType,
  };
}

type UpdateConnectionBody =
  paths["/api/model-provider-credentials/{id}"]["patch"]["requestBody"]["content"]["application/json"];

/** `PATCH /api/model-provider-credentials/{id}` of « Changer la clé »: the new key alone. */
export function keyUpdateBody(apiKey: string): UpdateConnectionBody {
  return { api_key: apiKey.trim() };
}

/** `PATCH /api/model-provider-credentials/{id}` of « Suspendre » / « Réactiver ». */
export function connectionSuspendBody(suspended: boolean): UpdateConnectionBody {
  return { suspended };
}

/** `PATCH /api/model-provider-credentials/{id}` of a rename: the label alone. */
export function connectionLabelBody(label: string): UpdateConnectionBody {
  return { label: label.trim() };
}

type TestConnectionBody = Omit<
  paths["/api/model-provider-credentials/test"]["post"]["requestBody"]["content"]["application/json"],
  "base_url"
> & { base_url?: string; config_id?: string };

/**
 * `POST /api/model-provider-credentials/test`: the key typed (or the stored one of `credentialId`,
 * when none is typed), tried against the configuration the form is attached to: the server reads
 * the endpoint off it, so a caller who may not name a free `base_url` can still test a gateway.
 */
export function connectionTestBody(input: {
  providerId: string;
  /** The configuration the form is attached to; a stored connection carries its own. */
  configId: string | null;
  apiKey: string;
  credentialId: string | null;
}): TestConnectionBody {
  const apiKey = input.apiKey.trim();
  return {
    providerId: input.providerId,
    ...(input.configId ? { config_id: input.configId } : {}),
    ...(apiKey ? { api_key: apiKey } : {}),
    ...(input.credentialId ? { credentialId: input.credentialId } : {}),
  };
}

type SeedBody = paths["/api/models/seed"]["post"]["requestBody"]["content"]["application/json"];

/** `POST /api/models/seed`: the onboarding's featured models, into the configuration. */
export function seedModelsBody(configId: string, modelIds: readonly string[]): SeedBody {
  return { config_id: configId, model_ids: [...modelIds] };
}

/**
 * The organization default's choices (audience `organizationDefault`): a model of an `organization`
 * configuration counts as served only when `GET /api/models` says an organization connection
 * serves it (`billed_to: "org"`, the computation `assertOrgServesDefault` repeats), the others
 * staying greyed with their reason; a model of a `members` configuration is served to each member
 * by their own connection, whatever the caller holds. A switched-off model is listed only when it
 * is the default.
 */
export function defaultModelGroups(
  models: readonly OrgModelInfo[],
  configs: readonly ModelConfigInfo[],
): PickerGroup[] {
  const candidates = models
    .filter((m) => m.enabled || m.is_default)
    .map((m) => ({
      ...m,
      billed_to: isSystemModel(m)
        ? ("system" as const)
        : m.billed_to === "org"
          ? ("org" as const)
          : null,
    }));
  return groupModelsForPicker(candidates, { configs, audience: "organizationDefault" });
}

type UpdateConfigBody =
  paths["/api/model-configs/{id}"]["patch"]["requestBody"]["content"]["application/json"];

/** `PATCH /api/model-configs/{id}`: one field at a time (the endpoint, the label, who provides it). */
export function configUpdateBody(
  change: { baseUrl: string } | { label: string } | { providedBy: ModelConfigInfo["provided_by"] },
): UpdateConfigBody {
  if ("baseUrl" in change) return { base_url: change.baseUrl.trim() };
  if ("label" in change) return { label: change.label.trim() };
  return { provided_by: change.providedBy };
}

/**
 * Why « Changer qui fournit la connexion » was refused, with the refusal's count; `null` for any
 * other failure, said by its `apiError.<code>` sentence.
 */
export function providedByRefusalOf(
  err: unknown,
  target: ModelConfigInfo["provided_by"],
): CountedKey | null {
  if (!(err instanceof ApiError)) return null;
  const count = (field: string) => {
    const value = err.details?.[field];
    return typeof value === "number" ? value : null;
  };
  if (err.code === "model_config_has_connections") {
    const n = count("connection_count");
    if (n === null) return null;
    return target === "organization"
      ? { key: "modelConfigs.side.refused.memberConnections", count: n }
      : { key: "modelConfigs.side.refused.orgConnections", count: n };
  }
  if (err.code === "model_config_holds_aliases") {
    const n = count("alias_count");
    return n === null ? null : { key: "modelConfigs.side.refused.aliases", count: n };
  }
  return null;
}

/**
 * What Moi ici › Mes clés de modèles says of a configuration for the caller: provided by the organization
 * (its state, and the caller's leftover personal connections there, `unused`), by the caller's
 * own connection (a live one first, with quota left when one has some, a subscription before a
 * key, as the server serves), or none.
 */
type PersonalServing =
  | { by: "org"; state: ConfigState; unused: ModelProviderCredentialInfo[] }
  | {
      by: "mine";
      connection: ModelProviderCredentialInfo;
      state: "active" | "reconnect" | "suspended";
    }
  | { by: "none" };

export function personalServing(
  config: Pick<ModelConfigInfo, "id" | "provided_by" | "org_connection">,
  own: readonly ModelProviderCredentialInfo[],
  now: number,
): PersonalServing {
  const mine = own.filter((c) => c.config_id === config.id);
  if (config.provided_by === "organization") {
    return { by: "org", state: orgState(config), unused: mine };
  }
  const inOrder = mine.filter(inService);
  const withQuota = inOrder.filter((c) => pendingQuota(c, now)?.scope !== "connection");
  const live = preferSubscription(
    withQuota.length > 0 ? withQuota : inOrder,
    (c) => c.authMode === "oauth2",
  );
  if (live) return { by: "mine", connection: live, state: "active" };
  const dead = mine.find((c) => !c.suspended);
  if (dead) return { by: "mine", connection: dead, state: "reconnect" };
  if (mine[0]) return { by: "mine", connection: mine[0], state: "suspended" };
  return { by: "none" };
}

// SPDX-License-Identifier: Apache-2.0

/**
 * Model configurations and their connections, read off the wire (pure).
 *
 * A **configuration** is a provider family the organization set up (its label, a gateway's
 * endpoint, its models, and who provides the connection: `provided_by`, the organization or each
 * member). A **connection** is a secret under it (an API key or a subscription): the
 * organization's (`owner_type: org`) or a member's own. The models belong to the configuration;
 * the connections of the side that provides it serve them.
 *
 * Every request body the models pages send is built here, so a test pins its payload.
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
 * What a configuration's row says of it. Provided by the organization: `active` (a live
 * organization connection), `reconnect` (they are all dead), `connect` (none). Provided by each
 * member: the caller's own connection first (`active`, or `reconnect` when theirs are all dead),
 * else `active` once another member's connection the caller reads (`personal`) is live, else
 * `connect`.
 */
export type ConfigState = "active" | "connect" | "reconnect";

export function configState(
  config: Pick<ModelConfigInfo, "provided_by" | "org_connection" | "own_connection">,
  personal: readonly Pick<ModelProviderCredentialInfo, "needs_reconnection">[],
): ConfigState {
  if (config.provided_by === "members") {
    if (config.own_connection === "active") return "active";
    if (config.own_connection === "needs_reconnection") return "reconnect";
    return personal.some((c) => !c.needs_reconnection) ? "active" : "connect";
  }
  return orgState(config);
}

/** The organization's connections of a configuration, as a row state. */
function orgState(config: Pick<ModelConfigInfo, "org_connection">): ConfigState {
  if (config.org_connection === "active") return "active";
  if (config.org_connection === "needs_reconnection") return "reconnect";
  return "connect";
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

/**
 * What a collapsed row says of the connections of the side that provides it, after its models.
 * Organization: none, their number when the caller reads them (`orgCount`, `null` without
 * `model-provider-credentials:read`), else the state alone. Members: how many are connected,
 * only when the caller may count them (`personal_connection_count`), else nothing.
 */
export type ConnectionSummary =
  | { key: "modelConfigs.summary.noOrgConnection" }
  | { key: "modelConfigs.summary.orgConnection" }
  | { key: "modelConfigs.summary.orgConnections"; count: number }
  | { key: "modelConfigs.summary.membersConnected"; count: number };

export function connectionSummary(
  config: Pick<ModelConfigInfo, "provided_by" | "org_connection" | "personal_connection_count">,
  orgCount: number | null,
): ConnectionSummary | null {
  if (config.provided_by === "members") {
    return config.personal_connection_count === null
      ? null
      : { key: "modelConfigs.summary.membersConnected", count: config.personal_connection_count };
  }
  if (config.org_connection === "none") return { key: "modelConfigs.summary.noOrgConnection" };
  if (orgCount === null || orgCount === 0) return { key: "modelConfigs.summary.orgConnection" };
  return { key: "modelConfigs.summary.orgConnections", count: orgCount };
}

/**
 * The organization connects only subscriptions: the LLM proxy (remote runs, API keys) never
 * serves through one.
 */
export function onlySubscriptions(org: readonly Pick<ModelProviderCredentialInfo, "authMode">[]) {
  return org.length > 0 && org.every((c) => c.authMode === "oauth2");
}

/**
 * The connections a row's « Reconnecter » repairs: the dead ones the caller may act on (a
 * subscription re-paired, an API key replaced), as the server's `allowed_actions` say.
 */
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

/** A way to connect a configuration: who owns the connection, and which kind of secret. */
export interface ConnectChoice {
  owner: "org" | "user";
  provider: ProviderRegistryEntry;
}

/**
 * The connect menu of a configuration, on the side that provides it only: for the organization
 * (`model-provider-credentials:write`), or with the caller's own secret (`:connect`, while the
 * caller has none yet in it: `own`, their own connections; a replacement is the connection's own
 * menu); by the kinds of secret the configuration accepts (API keys first, as the server lists
 * them).
 */
export function connectChoices(
  config: Pick<ModelConfigInfo, "id" | "accepts" | "provided_by">,
  registry: readonly ProviderRegistryEntry[],
  can: { org: boolean; personal: boolean },
  own: readonly Pick<ModelProviderCredentialInfo, "config_id">[],
): ConnectChoice[] {
  const providers = config.accepts.flatMap((accepted) => {
    const provider = registry.find((p) => p.providerId === accepted.provider_id);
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

/** The configuration already standing for a catalog provider (a gateway may have several). */
export function existingConfigFor(
  configs: readonly ModelConfigInfo[],
  provider: Pick<ProviderRegistryEntry, "providerId" | "baseUrlOverridable">,
): ModelConfigInfo | undefined {
  if (provider.baseUrlOverridable) return undefined;
  return configs.find(
    (c) =>
      c.provider_id === provider.providerId ||
      c.accepts.some((a) => a.provider_id === provider.providerId),
  );
}

/** The configuration a `409 model_config_exists` points at (`existing_config_id`), else `null`. */
export function existingConfigIdOf(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== "model_config_exists") return null;
  const id = err.details?.existing_config_id;
  return typeof id === "string" ? id : null;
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
    provider_id: input.provider.providerId,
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
 * The organization default's choices, in the order of the other pickers (the organization's
 * configurations, the instance's own last). The default also serves schedules, API keys and end
 * users, which only an organization connection can pay for, as the server's
 * `assertOrgServesDefault` checks per model: so the list is `groupModelsForPicker` with no human
 * payer (`scheduled`), where a model counts as served only when a live organization connection
 * serves it (`serves_model_ids`); a model of a configuration its members provide never is.
 * `credentials` is `undefined` when the caller cannot read the connections: the configuration's
 * own `org_connection` then decides, for every model of it. The others stay, greyed with their
 * reason. A switched-off model is listed only when it is the current default.
 */
export function defaultModelGroups(
  models: readonly OrgModelInfo[],
  configs: readonly ModelConfigInfo[],
  credentials: readonly ModelProviderCredentialInfo[] | undefined,
): PickerGroup[] {
  const served = new Set(
    (credentials ?? [])
      .filter((c) => c.owner_type === "org" && !c.needs_reconnection)
      .flatMap((c) => c.serves_model_ids),
  );
  const activeConfigs = new Set(
    configs.filter((c) => c.org_connection === "active").map((c) => c.id),
  );
  const candidates = models
    .filter((m) => m.enabled || m.is_default)
    .map((m) => {
      const orgServes =
        credentials === undefined
          ? m.config_id !== null && activeConfigs.has(m.config_id)
          : served.has(m.id);
      return {
        ...m,
        billed_to: isSystemModel(m) ? ("system" as const) : orgServes ? ("org" as const) : null,
      };
    });
  return groupModelsForPicker(candidates, { configs, scheduled: true });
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
 * Why « Changer qui fournit la connexion » was refused, with the count the refusal carries: the
 * connections of the side being left (`connection_count`, the members' own when leaving
 * `members`), the aliases on its models (`alias_count`), or the organization default among them.
 * `null` for any other failure, said by its `apiError.<code>` sentence.
 */
export type ProvidedByRefusal =
  | { key: "modelConfigs.side.refused.memberConnections"; count: number }
  | { key: "modelConfigs.side.refused.orgConnections"; count: number }
  | { key: "modelConfigs.side.refused.aliases"; count: number }
  | { key: "modelConfigs.side.refused.defaultModel" };

export function providedByRefusalOf(
  err: unknown,
  target: ModelConfigInfo["provided_by"],
): ProvidedByRefusal | null {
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
  if (err.code === "model_config_holds_default_model") {
    return { key: "modelConfigs.side.refused.defaultModel" };
  }
  return null;
}

/**
 * What Preferences › Models says of a configuration for the caller. Provided by the organization:
 * nothing for the caller to do, but the row says whether the organization's connection serves
 * (`state`), and the personal connections the caller still holds there (`unused`) serve nothing,
 * their owner may delete them. Provided by each member: the caller's own connection (a live one
 * first, a subscription before a key, as the server serves), or none yet.
 */
export type PersonalServing =
  | { by: "org"; state: ConfigState; unused: ModelProviderCredentialInfo[] }
  | { by: "mine"; connection: ModelProviderCredentialInfo; state: "active" | "reconnect" }
  | { by: "none" };

export function personalServing(
  config: Pick<ModelConfigInfo, "id" | "provided_by" | "org_connection">,
  own: readonly ModelProviderCredentialInfo[],
): PersonalServing {
  const mine = own.filter((c) => c.config_id === config.id);
  if (config.provided_by === "organization") {
    return { by: "org", state: orgState(config), unused: mine };
  }
  const live = preferSubscription(
    mine.filter((c) => !c.needs_reconnection),
    (c) => c.authMode === "oauth2",
  );
  if (live) return { by: "mine", connection: live, state: "active" };
  if (mine[0]) return { by: "mine", connection: mine[0], state: "reconnect" };
  return { by: "none" };
}

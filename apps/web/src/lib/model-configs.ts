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
 * A collapsed row's summary of the providing side's connections. `orgCount` is `null` when the
 * caller cannot read them; a members' count shows only when the server gives it.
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

/** A way to connect a configuration: who owns the connection, and which kind of secret. */
export interface ConnectChoice {
  owner: "org" | "user";
  provider: ProviderRegistryEntry;
}

/**
 * The connect menu of a configuration, on its providing side only: the organization's
 * (`can.org`), or the caller's own while they have none in it (`can.personal`, `own`); one entry
 * per kind of secret it accepts, in the server's order.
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
 * The organization default's choices. The default also serves calls with no member to pay
 * (`scheduled`), so a model counts as served only when a live organization connection serves it,
 * as the server's `assertOrgServesDefault` checks; the others stay, greyed with their reason.
 * `credentials` is `undefined` when the caller cannot read them: the configuration's
 * `org_connection` then decides. A switched-off model is listed only when it is the default.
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
 * Why « Changer qui fournit la connexion » was refused, with the refusal's count; `null` for any
 * other failure, said by its `apiError.<code>` sentence.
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
 * What Preferences › Models says of a configuration for the caller: provided by the organization
 * (its state, and the caller's leftover personal connections there, `unused`), by the caller's
 * own connection (a live one first, a subscription before a key, as the server serves), or none.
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

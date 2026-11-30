// SPDX-License-Identifier: Apache-2.0

/**
 * What a PERSON can pick in a model list, grouped by who pays for the call.
 *
 * Pure: no React, no I/O. The dashboard's pickers (an agent's Modèle section, a schedule's
 * Exécution, a run with options) and the chat's composer all feed `GET /api/models` through
 * here, so the same model reads the same way everywhere.
 *
 * `GET /api/models` already says, FOR THE CALLER, who pays (`billed_to`): `system` (a built-in
 * model), `org` (an organization connection of its configuration), `user` (one of the caller's
 * own connections), or `null` (none serves it). The model's configuration (`config_id`) says
 * what would, by the side that provides it (`provided_by`): an organization connection to add or
 * reconnect, or the caller's own connection. The groups are that, plus the caller's own connections to NAME a
 * personal group (« Ma clé perso »); an organization group is named by its configuration.
 */

import type { ModelPayer } from "@appstrate/core/model-payer";

export type PickerPayer = ModelPayer | null;

/** The fields of an `OrgModel` the picker reads (structural: web and chat rows both fit). */
export interface PickerModel {
  id: string;
  label: string | null;
  /** Upstream model id; `null` for a managed alias. */
  modelId: string | null;
  providerId?: string | null;
  provider_name?: string | null;
  /** Its model configuration; `null` for a built-in model and a managed alias. */
  config_id?: string | null;
  billed_to?: PickerPayer;
  enabled?: boolean;
  needs_reconnection?: boolean;
  is_default?: boolean;
}

/** One of the caller's own connections: it names a personal group and tells a dead key from none. */
export interface PickerCredential {
  id: string;
  label: string;
  /** The configuration it serves. */
  configId: string | null;
  /** A subscription (« Abonnement perso »), as opposed to an API key. */
  subscription: boolean;
  /** Dead: its owner must reconnect it. */
  needsReconnection: boolean;
  /** Set aside by its owner: it serves nothing until resumed. */
  suspended: boolean;
  /** The models (`GET /api/models` ids) it serves: its `serves_model_ids`. */
  modelIds: readonly string[];
}

/** The fields of a `ModelConfig` the picker reads. */
export interface PickerConfig {
  id: string;
  label: string;
  provided_by: "organization" | "members";
  org_connection: "active" | "needs_reconnection" | "suspended" | "none";
}

export type PickerReasonKind =
  | "disabled"
  | "orgUnavailable"
  | "orgConnectionMissing"
  | "orgSuspended"
  | "personalRequired"
  | "personalReconnect"
  | "personalSuspended"
  | "membersProvide";

export interface PickerEntry {
  model: PickerModel;
  isDefault: boolean;
  /** Why the model cannot be picked; `null` when it can. */
  blocked: PickerReasonKind | null;
}

export type PickerGroupKind = "org" | "personal" | "system";

export interface PickerGroup {
  key: string;
  kind: PickerGroupKind;
  /** The configuration's or the connection's name, or the service; `null` when unnamed. */
  name: string | null;
  /** A personal group served by a subscription (« Abonnement perso »). */
  subscription: boolean;
  /** Personal models the caller has no working connection for: what they can do about it. */
  needs: { service: string | null; fix: "add" | "reconnect" | null } | null;
  entries: PickerEntry[];
}

export interface PickerContext {
  /** The caller's own connections (never the organization's, never another member's). */
  credentials?: readonly PickerCredential[];
  /**
   * The organization's model configurations (`GET /api/model-configs`); `undefined` until known,
   * while which configuration would serve an unserved model is not: it carries no reason yet.
   */
  configs?: readonly PickerConfig[];
  /** The caller may add or reconnect a connection of their own (`model-provider-credentials:connect`). */
  canConnect?: boolean;
  /**
   * Who the call is for, when it is not the caller's own (absent: the caller pays). `schedule` — it
   * runs alone: no member pays, so only an organization connection serves it. `organizationDefault`
   * — the organization's default model, served to every member: an `organization` configuration's
   * model by an organization connection, a `members` one's by each member's own, whatever the
   * caller holds.
   */
  audience?: "schedule" | "organizationDefault";
}

const KIND_ORDER = { org: 0, personal: 1, system: 2 } as const;

/**
 * The connection that serves first among those that can: the server tries a subscription before
 * a key (its marginal cost is nil), then the oldest, which is list order. One helper for every
 * surface that says who serves.
 */
export function preferSubscription<T>(
  connections: readonly T[],
  isSubscription: (connection: T) => boolean,
): T | undefined {
  return connections.find(isSubscription) ?? connections[0];
}

function servingCredential(
  model: PickerModel,
  own: readonly PickerCredential[],
): PickerCredential | undefined {
  return preferSubscription(
    own.filter((credential) => credential.modelIds.includes(model.id)),
    (credential) => credential.subscription,
  );
}

/** A group's identity, and why its models cannot be picked (`disabled` is applied on top). */
type Placement = Omit<PickerGroup, "entries"> & { blocked: PickerReasonKind | null };

/** The organization's group of a model's configuration, blocked by `blocked` when not served. */
function orgPlacement(
  model: PickerModel,
  config: PickerConfig | undefined,
  blocked: PickerReasonKind | null,
): Placement {
  const configId = model.config_id ?? null;
  return {
    key: `org:${configId ?? "managed"}`,
    kind: "org",
    // A managed alias hides its provider (`provider_name` is null): it is just « Clé org ».
    name: config?.label ?? model.provider_name ?? null,
    subscription: false,
    needs: null,
    blocked,
  };
}

/** Why no organization connection serves a model: all suspended, a dead one to reconnect, or none. */
function unservedByOrg(model: PickerModel, config: PickerConfig | undefined): PickerReasonKind {
  if (config?.org_connection === "suspended") return "orgSuspended";
  const dead = config
    ? config.org_connection === "needs_reconnection"
    : model.needs_reconnection === true;
  return dead ? "orgUnavailable" : "orgConnectionMissing";
}

function place(model: PickerModel, context: PickerContext): Placement {
  const own = context.credentials ?? [];
  const config = context.configs?.find((candidate) => candidate.id === model.config_id);

  if (model.billed_to === "system") {
    return {
      key: "system",
      kind: "system",
      name: null,
      subscription: false,
      needs: null,
      blocked: null,
    };
  }

  if (model.billed_to === "org") return orgPlacement(model, config, null);

  // A members' configuration serves only the member who pays (a personal connection serving the
  // caller says it is one), so what the caller holds is beside the point when the call is not
  // theirs: a schedule, which no member pays for, is never served; the organization default is
  // served to each member by their own connection.
  if (
    context.audience !== undefined &&
    (model.billed_to === "user" || config?.provided_by === "members")
  ) {
    return {
      key: `members:${model.config_id ?? "unknown"}`,
      kind: "personal",
      name: config?.label ?? model.provider_name ?? null,
      subscription: false,
      needs: null,
      blocked: context.audience === "schedule" ? "membersProvide" : null,
    };
  }

  if (model.billed_to === "user") {
    const serving = servingCredential(model, own);
    return {
      key: `personal:${serving?.id ?? "unknown"}`,
      kind: "personal",
      name: serving?.label ?? null,
      subscription: serving?.subscription ?? false,
      needs: null,
      blocked: null,
    };
  }

  // Nothing serves it for the caller: say what would. Until the configurations are known, no
  // reason is definitive.
  if (!context.configs) return orgPlacement(model, undefined, null);
  if (config?.provided_by === "members") {
    const mine = own.filter((credential) => credential.configId === config.id);
    const service = config.label;
    // The caller set every connection of theirs aside: resuming one serves, adding none is needed.
    if (mine.length > 0 && mine.every((credential) => credential.suspended)) {
      return {
        key: `personal-needs:${config.id}`,
        kind: "personal",
        name: service,
        subscription: false,
        needs: { service, fix: null },
        blocked: "personalSuspended",
      };
    }
    // The caller's own dead connection is theirs to reconnect.
    const dead = mine.some((credential) => credential.needsReconnection && !credential.suspended);
    return {
      key: `personal-needs:${config.id}`,
      kind: "personal",
      name: service,
      subscription: false,
      needs: {
        service,
        fix: context.canConnect === true ? (dead ? "reconnect" : "add") : null,
      },
      blocked: dead ? "personalReconnect" : "personalRequired",
    };
  }
  return orgPlacement(model, config, unservedByOrg(model, config));
}

/**
 * The picker's groups, in reading order: the organization's configurations, then the caller's
 * own connections, then the instance. A group the caller cannot use at all (no connection of
 * their own for a configuration) comes last, its models greyed with the reason.
 */
export function groupModelsForPicker(
  models: readonly PickerModel[],
  context: PickerContext = {},
): PickerGroup[] {
  const groups = new Map<string, PickerGroup>();
  for (const model of models) {
    const { blocked, ...identity } = place(model, context);
    let group = groups.get(identity.key);
    if (!group) {
      group = { ...identity, entries: [] };
      groups.set(identity.key, group);
    }
    group.entries.push({
      model,
      isDefault: model.is_default === true,
      blocked: model.enabled === false ? "disabled" : blocked,
    });
  }
  const rank = (group: PickerGroup) => (group.needs ? 3 : KIND_ORDER[group.kind]);
  return [...groups.values()].sort(
    (a, b) => rank(a) - rank(b) || (a.name ?? "").localeCompare(b.name ?? ""),
  );
}

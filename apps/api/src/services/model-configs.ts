// SPDX-License-Identifier: Apache-2.0

/**
 * Model configurations (`model_configs`): a provider family, or a gateway endpoint, as the
 * organization offers it. An organization may hold several of one family or endpoint, each
 * with its own side (`provided_by`), so Sonnet can be paid by the organization and Opus by
 * each member. A configuration owns its models (`org_models.config_id`) and its connections
 * (`model_provider_credentials.config_id`); which connection serves a model is decided in
 * `org-models.ts` from the configuration's connections.
 */

import {
  and,
  count,
  countDistinct,
  eq,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  modelConfigs,
  modelProviderCredentials,
  organizations,
  orgModels,
  orgPackageSettings,
  packages,
  schedules,
  spacePackages,
  spaces,
  type ModelConfigProvidedBy,
} from "@appstrate/db/schema";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { ModelConfigConnectionState, ModelConfigInfo } from "@appstrate/shared-types";
import { ApiError, conflict, invalidRequest, notFound } from "../lib/errors.ts";
import type { ModelCredentialCaller } from "./model-providers/credentials.ts";
import { inTransaction, isUuid, scopedWhere, type DbOrTx } from "../lib/db-helpers.ts";
import { toISORequired } from "../lib/date-helpers.ts";
import { getModelProvider, listModelProviders } from "./model-providers/registry.ts";
import {
  configProviderOf,
  connectionFitsConfig,
  connectionFitsSide,
  isGatewayProvider,
} from "./model-providers/credential-chain.ts";
import { clearResolvedModelCache } from "./resolved-model-cache.ts";
import { defaultModel } from "./org-models.ts";
import { activeHereSql } from "./package-activation.ts";
import { placementRowJoin } from "./package-placement.ts";
import { effectiveSettingsSql, orgSettingsJoin } from "./package-settings.ts";

export type ModelConfigRow = typeof modelConfigs.$inferSelect;

/**
 * One configuration of the org; `null` for an unknown id, another org's, or a non-UUID. `lock`
 * reads it `FOR SHARE` / `FOR UPDATE` in the transaction `executor` is.
 */
export async function loadModelConfig(
  orgId: string,
  id: string,
  executor: DbOrTx = db,
  lock?: "share" | "update",
): Promise<ModelConfigRow | null> {
  if (!isUuid(id)) return null;
  const query = executor
    .select()
    .from(modelConfigs)
    .where(scopedWhere(modelConfigs, { orgId, extra: [eq(modelConfigs.id, id)] }))
    .limit(1);
  const [row] = lock ? await query.for(lock) : await query;
  return row ?? null;
}

/** {@link loadModelConfig}, a missing configuration being the 404. */
export async function requireModelConfig(
  orgId: string,
  id: string,
  executor: DbOrTx = db,
  lock?: "share" | "update",
): Promise<ModelConfigRow> {
  const config = await loadModelConfig(orgId, id, executor, lock);
  if (!config) throw notFound("Model configuration not found");
  return config;
}

/**
 * The default label of a configuration, or of a connection of it: the provider's name,
 * prefixed by a gateway configuration's host (`baseUrl`, set on a gateway's only).
 */
export function deriveConfigLabel(providerId: string, baseUrl: string | null): string {
  const name = getModelProvider(providerId)?.displayName ?? providerId;
  const host = baseUrl ? URL.parse(baseUrl)?.host : null;
  return host ? `${host} · ${name}` : name;
}

/**
 * `label`, or else the provider's derived label, numbered (`Anthropic 2`) when another
 * configuration of the organization already carries it.
 */
async function configLabel(
  executor: DbOrTx,
  orgId: string,
  providerId: string,
  baseUrl: string | null,
  requested: string | undefined,
): Promise<string> {
  const explicit = requested?.trim();
  if (explicit) return explicit;
  const derived = deriveConfigLabel(providerId, baseUrl);
  const taken = new Set(
    (
      await executor
        .select({ label: modelConfigs.label })
        .from(modelConfigs)
        .where(scopedWhere(modelConfigs, { orgId }))
    ).map((row) => row.label),
  );
  let label = derived;
  for (let n = 2; taken.has(label); n++) label = `${derived} ${n}`;
  return label;
}

/** The configurations of a non-gateway family, read `FOR SHARE`, oldest first. */
function familyConfigs(executor: DbOrTx, orgId: string, providerId: string) {
  return executor
    .select()
    .from(modelConfigs)
    .where(
      scopedWhere(modelConfigs, {
        orgId,
        extra: [eq(modelConfigs.providerId, providerId), isNull(modelConfigs.baseUrl)],
      }),
    )
    .orderBy(modelConfigs.createdAt)
    .for("share");
}

/** A connection without `config_id` needs a configuration only a `models:write` holder creates. */
function modelConfigRequired(providerId: string): ApiError {
  return conflict(
    "model_config_required",
    `This organization has no configuration for provider ${providerId}: pass config_id, or ask a member who manages models to create it`,
  );
}

/**
 * The refusal of anything only the other side may do on a configuration provided by
 * `providedBy`: a connection of the other side, an alias in a `members` configuration.
 */
export function modelConfigProvidedBy(providedBy: ModelConfigProvidedBy): ApiError {
  return providedBy === "organization"
    ? conflict(
        "model_config_provided_by_organization",
        "This model configuration is provided by the organization: a personal connection serves nothing there.",
      )
    : conflict(
        "model_config_provided_by_members",
        "This model configuration is provided by each member: only a member's own connection serves it, never an organization connection or an alias.",
      );
}

/** Refuse a connection (`ownerUserId`, `null` = the organization's) of the side `providedBy` does not name. */
export function assertConnectionSide(
  providedBy: ModelConfigProvidedBy,
  ownerUserId: string | null,
): void {
  if (!connectionFitsSide(providedBy, ownerUserId)) throw modelConfigProvidedBy(providedBy);
}

/** Who creates a connection (`userId`) and who owns it (`ownerUserId`, `null` = the organization). */
interface ConnectionOwner {
  userId: string | null;
  ownerUserId: string | null;
}

/**
 * What a missing family configuration becomes: created (`create`, the caller holds
 * `models:write`), left missing (`allow`, the same caller judged without writing), or refused.
 */
type MissingConfig = "create" | "allow" | "refuse";

/** Several configurations of the family could take the connection: it must name one. */
function modelConfigAmbiguous(providerId: string, candidates: number): ApiError {
  return conflict(
    "model_config_ambiguous",
    `This organization has ${candidates} configurations of provider ${providerId} for this connection: pass config_id`,
    { config_count: candidates },
  );
}

/**
 * The configuration a connection that names none joins, for a non-gateway provider: the
 * family's only configuration, else the only one of the connection's side; several of that
 * side are ambiguous. With none, as `missing` says; one created is provided by the side of the
 * connection that creates it. A gateway has no implicit one, its endpoint must be chosen.
 */
async function ensureModelConfig(
  executor: DbOrTx,
  orgId: string,
  providerId: string,
  owner: ConnectionOwner,
  missing: MissingConfig,
): Promise<ModelConfigRow | null> {
  const configProviderId = configProviderOf(providerId);
  if (isGatewayProvider(configProviderId)) {
    throw invalidRequest(
      `Provider ${providerId} takes its endpoint from a configuration: pass config_id`,
      "config_id",
    );
  }
  if (missing === "create") {
    // Two connections creating the family's first configuration at once make one, not two.
    await executor.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`model-config-family:${orgId}:${configProviderId}`})::bigint)`,
    );
  }
  const configs = await familyConfigs(executor, orgId, configProviderId);
  if (configs.length === 1) return configs[0]!;
  if (configs.length > 1) {
    const side = configs.filter((c) => connectionFitsSide(c.providedBy, owner.ownerUserId));
    if (side.length === 1) return side[0]!;
    throw modelConfigAmbiguous(providerId, side.length || configs.length);
  }
  if (missing === "refuse") throw modelConfigRequired(providerId);
  if (missing === "allow") return null;
  const [row] = await executor
    .insert(modelConfigs)
    .values({
      orgId,
      providerId: configProviderId,
      label: await configLabel(executor, orgId, configProviderId, null, undefined),
      providedBy: owner.ownerUserId === null ? "organization" : "members",
      createdBy: owner.userId,
    })
    .returning();
  return row!;
}

function connectionProviderMismatch(providerId: string, config: ModelConfigRow): ApiError {
  return new ApiError({
    status: 400,
    code: "connection_provider_mismatch",
    title: "Invalid Request",
    detail: `A ${providerId} connection does not fit the configuration '${config.label}' (${config.providerId})`,
    param: "config_id",
  });
}

/** The named configuration a connection of `providerId` joins: the org's, and fit for it. */
export async function requireConnectionConfig(
  executor: DbOrTx,
  orgId: string,
  providerId: string,
  configId: string,
  lock?: "share",
): Promise<ModelConfigRow> {
  const config = await requireModelConfig(orgId, configId, executor, lock);
  if (!connectionFitsConfig(providerId, config.providerId)) {
    throw connectionProviderMismatch(providerId, config);
  }
  return config;
}

async function admitConnectionConfig(
  executor: DbOrTx,
  orgId: string,
  providerId: string,
  named: string | null | undefined,
  owner: ConnectionOwner,
  missing: MissingConfig,
): Promise<ModelConfigRow | null> {
  const config =
    named == null
      ? await ensureModelConfig(executor, orgId, providerId, owner, missing)
      : await requireConnectionConfig(executor, orgId, providerId, named, "share");
  if (config) assertConnectionSide(config.providedBy, owner.ownerUserId);
  return config;
}

/**
 * The configuration a new connection of `providerId` owned by `ownerUserId` (`null` = the
 * organization) joins: the named one (it must be the org's and fit the provider), else the
 * provider's family configuration, found, or created when `mayCreate` (the caller holds
 * `models:write`) and it is missing. Either way it must be provided by the connection's side.
 * Read `FOR SHARE`: in the transaction that inserts the connection, this holds off a concurrent
 * side or endpoint change until it commits, and {@link updateModelConfig}'s guard then sees it.
 */
export async function resolveConnectionConfig(
  executor: DbOrTx,
  orgId: string,
  providerId: string,
  named: string | null | undefined,
  owner: ConnectionOwner,
  mayCreate: boolean,
): Promise<ModelConfigRow> {
  const config = await admitConnectionConfig(
    executor,
    orgId,
    providerId,
    named,
    owner,
    mayCreate ? "create" : "refuse",
  );
  if (!config) throw new Error("resolveConnectionConfig: no configuration created");
  return config;
}

/**
 * {@link resolveConnectionConfig}'s refusals, judged without writing (a pairing mint): a missing
 * family configuration the caller may create passes, the redeem creates it.
 */
export async function assertConnectionConfigAdmits(
  orgId: string,
  providerId: string,
  named: string | null | undefined,
  owner: ConnectionOwner,
  mayCreate: boolean,
): Promise<void> {
  await admitConnectionConfig(db, orgId, providerId, named, owner, mayCreate ? "allow" : "refuse");
}

// ─── CRUD ──────────────────────────────────────────────────────────────────

/** One spelling per endpoint: lowercase scheme and host (URL parsing), no trailing slash, no fragment. */
function canonicalBaseUrl(raw: string): string {
  const url = new URL(raw);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

interface CreateModelConfigInput {
  providerId: string;
  label?: string;
  baseUrl?: string;
  providedBy?: ModelConfigProvidedBy;
}

/** `base_url` belongs to a gateway configuration, and only to one. */
function checkBaseUrl(providerId: string, baseUrl: string | null | undefined): void {
  const gateway = isGatewayProvider(providerId);
  if (gateway && !baseUrl) {
    throw invalidRequest(`Provider ${providerId} needs a base_url`, "base_url");
  }
  if (!gateway && baseUrl != null) {
    throw invalidRequest(`Provider ${providerId} does not accept a base_url`, "base_url");
  }
}

export async function createModelConfig(
  orgId: string,
  userId: string | null,
  input: CreateModelConfigInput,
): Promise<string> {
  if (!getModelProvider(input.providerId)) {
    throw invalidRequest(`Unknown providerId: ${input.providerId}`, "providerId");
  }
  const providerId = configProviderOf(input.providerId);
  checkBaseUrl(providerId, input.baseUrl);
  const baseUrl = input.baseUrl ? canonicalBaseUrl(input.baseUrl) : null;
  const [row] = await db
    .insert(modelConfigs)
    .values({
      orgId,
      providerId,
      label: await configLabel(db, orgId, providerId, baseUrl, input.label),
      baseUrl,
      providedBy: input.providedBy ?? "organization",
      createdBy: userId,
    })
    .returning({ id: modelConfigs.id });
  return row!.id;
}

interface UpdateModelConfigPatch {
  label?: string;
  baseUrl?: string;
  providedBy?: ModelConfigProvidedBy;
}

/** The connections of configuration `id`, all of them or one side's (`null` = the organization's). */
function configConnectionsWhere(orgId: string, id: string, side?: ModelConfigProvidedBy) {
  return and(
    eq(modelProviderCredentials.orgId, orgId),
    eq(modelProviderCredentials.configId, id),
    side === undefined
      ? undefined
      : side === "organization"
        ? isNull(modelProviderCredentials.ownerUserId)
        : isNotNull(modelProviderCredentials.ownerUserId),
  );
}

function configAliasesWhere(orgId: string, id: string) {
  return and(eq(orgModels.orgId, orgId), eq(orgModels.configId, id), eq(orgModels.aliased, true));
}

export async function updateModelConfig(
  orgId: string,
  id: string,
  patch: UpdateModelConfigPatch,
): Promise<void> {
  const set: Partial<typeof modelConfigs.$inferInsert> = { updatedAt: new Date() };
  if (patch.label !== undefined) set.label = patch.label;
  if (patch.providedBy !== undefined) set.providedBy = patch.providedBy;
  await inTransaction(db, async (tx) => {
    // Locked in its own statement: a connection admission holds the row FOR SHARE until it
    // commits, so the guarded UPDATE below, a later statement with a fresh snapshot, sees it.
    const config = await requireModelConfig(orgId, id, tx, "update");
    let baseUrl: string | undefined;
    if (patch.baseUrl !== undefined) {
      checkBaseUrl(config.providerId, patch.baseUrl);
      baseUrl = set.baseUrl = canonicalBaseUrl(patch.baseUrl);
    }
    // A stored key is sent to its configuration's endpoint: moving the endpoint would re-aim
    // every key. A side change would leave the abandoned side's connections serving nothing,
    // and a `members` configuration serves no alias.
    const movesEndpoint = baseUrl !== undefined && baseUrl !== config.baseUrl;
    const switchesSide = patch.providedBy !== undefined && patch.providedBy !== config.providedBy;
    const toMembers = switchesSide && patch.providedBy === "members";
    const abandoned = movesEndpoint ? undefined : config.providedBy;
    const guards = [
      ...(movesEndpoint || switchesSide
        ? [
            notExists(
              tx
                .select({ one: sql`1` })
                .from(modelProviderCredentials)
                .where(configConnectionsWhere(orgId, id, abandoned)),
            ),
          ]
        : []),
      ...(toMembers
        ? [
            notExists(
              tx
                .select({ one: sql`1` })
                .from(orgModels)
                .where(configAliasesWhere(orgId, id)),
            ),
          ]
        : []),
    ];
    const updated = await tx
      .update(modelConfigs)
      .set(set)
      .where(scopedWhere(modelConfigs, { orgId, extra: [eq(modelConfigs.id, id), ...guards] }))
      .returning({ id: modelConfigs.id });
    if (updated.length === 0) throw await updateRefusal(tx, orgId, id, abandoned);
  });
  // The endpoint and the side decide what serves a model.
  clearResolvedModelCache();
}

/**
 * Why {@link updateModelConfig}'s guarded UPDATE matched no row: connections in the way (all of
 * them for an endpoint move, the abandoned side's for a side change), else an alias.
 */
async function updateRefusal(
  executor: DbOrTx,
  orgId: string,
  id: string,
  abandoned: ModelConfigProvidedBy | undefined,
): Promise<ApiError> {
  const [connections] = await executor
    .select({ n: count() })
    .from(modelProviderCredentials)
    .where(configConnectionsWhere(orgId, id, abandoned));
  if (connections!.n > 0) {
    return conflict(
      "model_config_has_connections",
      abandoned === undefined
        ? "This configuration has connections: remove them before changing its endpoint."
        : "This configuration has connections of the side it stops being provided by: remove them before changing who provides it, they would serve nothing.",
      { connection_count: connections!.n },
    );
  }
  const [aliases] = await executor
    .select({ n: count() })
    .from(orgModels)
    .where(configAliasesWhere(orgId, id));
  return conflict(
    "model_config_holds_aliases",
    "This configuration holds aliased models, which only an organization connection serves: remove them before letting each member provide it.",
    { alias_count: aliases!.n },
  );
}

/** What a configuration deletion removed, for the audit trail. */
interface DeletedModelConfig {
  config: Pick<ModelConfigRow, "id" | "providerId" | "label">;
  connections: { id: string; providerId: string; label: string; ownerUserId: string | null }[];
  models: { id: string; modelId: string; label: string }[];
}

/**
 * Delete a configuration with its connections and models (FK cascade), and the default pointers
 * naming a removed model, in one transaction; say what went. The caller audits each removal.
 */
export async function deleteModelConfig(orgId: string, id: string): Promise<DeletedModelConfig> {
  const removed = await inTransaction(db, async (tx) => {
    // Locked first: a connection admitted meanwhile (`FOR SHARE`) commits before the reads below.
    const config = await requireModelConfig(orgId, id, tx, "update");
    const connections = await tx
      .select({
        id: modelProviderCredentials.id,
        providerId: modelProviderCredentials.providerId,
        label: modelProviderCredentials.label,
        ownerUserId: modelProviderCredentials.ownerUserId,
      })
      .from(modelProviderCredentials)
      .where(configConnectionsWhere(orgId, id));
    const models = await tx
      .select({ id: orgModels.id, modelId: orgModels.modelId, label: orgModels.label })
      .from(orgModels)
      .where(and(eq(orgModels.orgId, orgId), eq(orgModels.configId, id)));
    await tx
      .delete(modelConfigs)
      .where(scopedWhere(modelConfigs, { orgId, extra: [eq(modelConfigs.id, id)] }));
    await defaultModel.clearDanglingPointers(
      orgId,
      models.map((m) => m.id),
      tx,
    );
    return {
      config: { id: config.id, providerId: config.providerId, label: config.label },
      connections,
      models,
    };
  });
  clearResolvedModelCache();
  return removed;
}

// ─── Listing ───────────────────────────────────────────────────────────────

/** The providers whose connections fit a configuration of `configProviderId`, API keys first. */
function acceptedProviders(configProviderId: string): ModelConfigInfo["accepts"] {
  return listModelProviders()
    .filter((def) => connectionFitsConfig(def.providerId, configProviderId))
    .sort((a, b) => Number(a.authMode === "oauth2") - Number(b.authMode === "oauth2"))
    .map((def) => ({
      providerId: def.providerId,
      displayName: def.displayName,
      authMode: def.authMode,
    }));
}

/**
 * Who reads the configurations: whether they may read the organization's credentials, and the
 * payer whose own connection's state is read (`null`: none).
 */
type DescribeOptions = Pick<ModelCredentialCaller, "readsOrg" | "userId">;

/**
 * The agents (distinct packages) pinned on a model of these configurations, by a switched-on
 * space placement or by the organization's level of their settings, and the enabled schedules of
 * an agent active in their space whose effective model is one: its override, else the agent's
 * settings there (`effectiveSettingsSql`), else the organization default (the scheduler's rule).
 * A pin is the text `org_models.id::text`, as the default model's.
 */
async function pinnedCounts(orgId: string, ids: string[]) {
  const pinnedBy = (modelId: AnyPgColumn) =>
    and(
      eq(sql`${orgModels.id}::text`, modelId),
      eq(orgModels.orgId, orgId),
      inArray(orgModels.configId, ids),
    );
  const [placementPins, orgPins, schedulePins] = await Promise.all([
    db
      .selectDistinct({ configId: orgModels.configId, packageId: spacePackages.packageId })
      .from(spacePackages)
      .innerJoin(spaces, and(eq(spaces.id, spacePackages.spaceId), eq(spaces.orgId, orgId)))
      .innerJoin(orgModels, pinnedBy(spacePackages.modelId))
      .where(eq(spacePackages.enabled, true)),
    db
      .selectDistinct({ configId: orgModels.configId, packageId: orgPackageSettings.packageId })
      .from(orgPackageSettings)
      .innerJoin(orgModels, pinnedBy(orgPackageSettings.modelId))
      .where(eq(orgPackageSettings.orgId, orgId)),
    db
      .select({ configId: orgModels.configId, n: count(schedules.id) })
      .from(schedules)
      .innerJoin(packages, eq(packages.id, schedules.packageId))
      // Required by `activeHereSql`: without it every package falls back to the default.
      .leftJoin(spacePackages, placementRowJoin(schedules.packageId, schedules.spaceId))
      .leftJoin(orgPackageSettings, orgSettingsJoin(schedules.packageId, schedules.orgId))
      .innerJoin(organizations, eq(organizations.id, schedules.orgId))
      // The effective model, as the scheduler resolves it: the schedule's own, else the agent's
      // in its space, else the organization default.
      .innerJoin(
        orgModels,
        eq(
          sql`${orgModels.id}::text`,
          sql`COALESCE(${schedules.modelIdOverride}, ${effectiveSettingsSql.modelId}, ${organizations.defaultModelId})`,
        ),
      )
      .where(
        and(
          eq(schedules.orgId, orgId),
          eq(schedules.enabled, true),
          // The scheduler fires nothing for an agent not active in its space.
          activeHereSql(schedules.spaceId),
          eq(orgModels.orgId, orgId),
          inArray(orgModels.configId, ids),
        ),
      )
      .groupBy(orgModels.configId),
  ]);
  const agents = new Map<string, Set<string>>();
  for (const { configId, packageId } of [...placementPins, ...orgPins]) {
    if (configId === null) continue;
    agents.set(configId, (agents.get(configId) ?? new Set()).add(packageId));
  }
  const agentPins = [...agents].map(([configId, pkgs]) => ({ configId, n: pkgs.size }));
  return [agentPins, schedulePins] as const;
}

/**
 * The wire shape of these configurations, from grouped reads. `needs_reconnection` is the
 * authority on whether a connection is dead. `personal_connection_count` (the distinct members
 * holding a personal connection of it, whatever its side) and the pinned agent and schedule
 * counts are given only to a caller who may read the organization's credentials (`readsOrg`).
 */
async function describeConfigs(
  orgId: string,
  configs: readonly ModelConfigRow[],
  options: DescribeOptions,
): Promise<ModelConfigInfo[]> {
  if (configs.length === 0) return [];
  const ids = configs.map((c) => c.id);
  const [stateRows, personalCounts, modelCounts, [agentPins, schedulePins]] = await Promise.all([
    // The organization's connections and the caller's own: the two states the row reads.
    db
      .select({
        configId: modelProviderCredentials.configId,
        ownerUserId: modelProviderCredentials.ownerUserId,
        needsReconnection: modelProviderCredentials.needsReconnection,
        suspended: modelProviderCredentials.suspended,
      })
      .from(modelProviderCredentials)
      .where(
        and(
          eq(modelProviderCredentials.orgId, orgId),
          inArray(modelProviderCredentials.configId, ids),
          options.userId === null
            ? isNull(modelProviderCredentials.ownerUserId)
            : or(
                isNull(modelProviderCredentials.ownerUserId),
                eq(modelProviderCredentials.ownerUserId, options.userId),
              ),
        ),
      ),
    db
      .select({
        configId: modelProviderCredentials.configId,
        members: countDistinct(modelProviderCredentials.ownerUserId),
      })
      .from(modelProviderCredentials)
      .where(
        and(
          eq(modelProviderCredentials.orgId, orgId),
          isNotNull(modelProviderCredentials.ownerUserId),
          inArray(modelProviderCredentials.configId, ids),
        ),
      )
      .groupBy(modelProviderCredentials.configId),
    db
      .select({ configId: orgModels.configId, models: count(orgModels.id) })
      .from(orgModels)
      .where(and(eq(orgModels.orgId, orgId), inArray(orgModels.configId, ids)))
      .groupBy(orgModels.configId),
    options.readsOrg ? pinnedCounts(orgId, ids) : [[], []],
  ]);
  const stateOf = (configId: string, ownerUserId: string | null): ModelConfigConnectionState => {
    const mine = stateRows.filter((c) => c.configId === configId && c.ownerUserId === ownerUserId);
    const inService = mine.filter((c) => !c.suspended);
    if (inService.some((c) => !c.needsReconnection)) return "active";
    if (inService.length > 0) return "needs_reconnection";
    return mine.length > 0 ? "suspended" : "none";
  };
  const personalOf = new Map(personalCounts.map((r) => [r.configId, r.members]));
  const modelsOf = new Map(modelCounts.map((r) => [r.configId, r.models]));
  const agentPinsOf = new Map(agentPins.map((r) => [r.configId, r.n]));
  const schedulePinsOf = new Map(schedulePins.map((r) => [r.configId, r.n]));
  return configs
    .map((config): ModelConfigInfo => ({
      id: config.id,
      providerId: config.providerId,
      provider_name: getModelProvider(config.providerId)?.displayName ?? null,
      label: config.label,
      base_url: config.baseUrl,
      provided_by: config.providedBy,
      accepts: acceptedProviders(config.providerId),
      org_connection: stateOf(config.id, null),
      personal_connection_count: options.readsOrg ? (personalOf.get(config.id) ?? 0) : null,
      // A personal connection serves only a `members` configuration.
      own_connection:
        options.userId === null || config.providedBy !== "members"
          ? "none"
          : stateOf(config.id, options.userId),
      model_count: modelsOf.get(config.id) ?? 0,
      pinned_agent_count: options.readsOrg ? (agentPinsOf.get(config.id) ?? 0) : null,
      pinned_schedule_count: options.readsOrg ? (schedulePinsOf.get(config.id) ?? 0) : null,
      createdAt: toISORequired(config.createdAt),
      updatedAt: toISORequired(config.updatedAt),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Every configuration of the org, sorted by label. */
export async function listModelConfigs(
  orgId: string,
  options: DescribeOptions,
): Promise<ModelConfigInfo[]> {
  const configs = await db.select().from(modelConfigs).where(scopedWhere(modelConfigs, { orgId }));
  return describeConfigs(orgId, configs, options);
}

/** One configuration of the org; `undefined` for an unknown id or another org's. */
export async function getModelConfigInfo(
  orgId: string,
  id: string,
  options: DescribeOptions,
): Promise<ModelConfigInfo | undefined> {
  const config = await loadModelConfig(orgId, id);
  return config ? (await describeConfigs(orgId, [config], options))[0] : undefined;
}

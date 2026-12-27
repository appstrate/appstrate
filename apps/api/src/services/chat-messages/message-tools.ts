// SPDX-License-Identifier: Apache-2.0

/**
 * What a message holds of its assistant's list: the platform's own tools, as its settings select
 * them, and every other integration, prepared as a launch by hand prepares them, in the person's own
 * space. One that cannot be had is left out and told (`left-out.ts`), unless it is required: the
 * message is then refused as that launch is.
 */

import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import type { ResolutionFieldError } from "@appstrate/core/api-errors";
import { UNAVAILABLE_INTEGRATION_REASONS } from "@appstrate/afps-runtime/bundle";
import { PLATFORM_INTEGRATION_ID, providesWorkspace } from "@appstrate/core/integration";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import { asRecord } from "@appstrate/core/safe-json";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { matchesAuthorizedUriSpec } from "@appstrate/afps-shared/authorized-uris";
import { getEnv } from "@appstrate/env";
import type { ConnectOfferPolicy } from "../../lib/connect-offer-policy.ts";
import { ApiError } from "../../lib/errors.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { beyondProposal, mayTakeIntegrations } from "../addable-integrations.ts";
import { withoutMemoryTools } from "../agent-memory.ts";
import { refuseMissingConnections, resolveIntegrationReadiness } from "../agent-readiness.ts";
import { NEW_ASSISTANT_INTEGRATIONS } from "../assistant/assistant.ts";
import type { AssistantState } from "../assistant/settings.ts";
import {
  connectionSnapshot,
  sandboxMissingFor,
  translateResolutionError,
  type ConnectionSnapshot,
} from "../integration-connection-resolver.ts";
import { sourceKindOrNone } from "../integration-manifest-helpers.ts";
import {
  fetchIntegrationManifest,
  resolveRunIntegrationVersions,
  type IntegrationManifestCache,
  type ResolvedIntegrationVersionMap,
} from "../integration-service.ts";
import {
  resolveIntegrationSpawns,
  type DroppedIntegration,
  type UnavailableSelectedTool,
} from "../integration-spawn-resolver.ts";
import { declaredToolNames } from "../integration-tool-catalog.ts";
import { assertSandboxBackend } from "../orchestrator/sandbox-backends.ts";
import { requireResolvedVersions } from "../run-integration-versions.ts";
import { appstrateToolsOf } from "../run-loop/tool-sources/appstrate-source.ts";
import { runGoesWithout } from "../run-tools-mcp.ts";
import {
  leftOutOnConnection,
  leftOutOnSpawn,
  leftOutOnTools,
  leftOutOnVersion,
  OWN_SERVER,
  WITHOUT_SANDBOX,
  type LeftOut,
  type LeftOutIntegrations,
} from "./left-out.ts";
import { CONTINUE_RUN_TOOL, START_RUN_TOOL } from "./run-tools.ts";

export interface MessageTools extends ConnectionSnapshot {
  specs: IntegrationSpawnSpec[];
  integrationVersions: ResolvedIntegrationVersionMap;
  /** The integrations of `specs` the message cannot go without. */
  requiredIntegrationIds: ReadonlySet<string>;
  /** Its sandbox holds a workspace: one of its local integrations works in it. */
  sandboxWorkspace: boolean;
  /** Selected tools it cannot be given, which its run records. */
  unavailable: readonly UnavailableSelectedTool[];
  leftOut: LeftOut;
  /** The platform's tools held, by the name their server gives each, whoever serves them. */
  names: ReadonlySet<string>;
}

export interface MessageToolsInput {
  /** The person's own space. */
  scope: SpaceScope;
  userId: string;
  chatSessionId: string;
  /** `null`: a role preview, which holds what a new assistant does. */
  assistant: { packageId: string; state: AssistantState } | null;
  /** What the person may do in their own space. */
  permissions: ReadonlySet<string>;
  /** The conversation is limited to its origin space. */
  restricted: boolean;
  /** Links on a refusal, for a sender that shows them. */
  connectOffers?: ConnectOfferPolicy | null | undefined;
}

/** The person's own, which a role preview brings nothing of. */
const NOT_IN_A_PREVIEW: ReadonlySet<string> = new Set(["propose_settings", ASK_USER_TOOL_NAME]);

const NOTHING_CONNECTED: ConnectionSnapshot = {
  resolved: null,
  integrationsUnbound: [],
  servedWithoutConnection: [],
};

export async function resolveMessageTools(input: MessageToolsInput): Promise<MessageTools> {
  const { scope, userId, assistant } = input;
  const actor = { type: "user", id: userId } as const;
  const state = assistant?.state;
  const listed = state?.manifest ?? NEW_ASSISTANT_INTEGRATIONS;
  const entries = parseManifestIntegrations(listed).filter(
    ({ id }) => id !== PLATFORM_INTEGRATION_ID,
  );
  const mayTake = mayTakeIntegrations(input.permissions);
  const others = assistant && mayTake ? entries : [];
  const required = new Set(others.filter((entry) => entry.required).map(({ id }) => id));
  const manifestCache: IntegrationManifestCache = new Map();
  const leftOut: LeftOutIntegrations = new Map();
  /** The manifest with the integrations of `others` that are still held, and `also`. */
  const holding = (...also: string[]) =>
    onlyIntegrations(
      listed,
      new Set([...others.flatMap(({ id }) => (leftOut.has(id) ? [] : [id])), ...also]),
    );

  const frozen = await resolveRunIntegrationVersions({
    agentManifest: holding(PLATFORM_INTEGRATION_ID),
    orgId: scope.orgId,
    manifestCache,
  });
  if (!frozen.ok) {
    const needed = frozen.unresolved.find(
      ({ name }) => name === PLATFORM_INTEGRATION_ID || required.has(name),
    );
    if (needed) {
      naming(needed.name, () => requireResolvedVersions({ ...frozen, unresolved: [needed] }));
    }
    for (const { name, versionSpec } of frozen.unresolved) {
      leftOut.set(name, leftOutOnVersion(versionSpec));
    }
  }
  const cascade: CascadeInput | null =
    assistant && others.length > 0
      ? { ...input, packageId: assistant.packageId, holding, required, leftOut, manifestCache }
      : null;
  const connections = cascade ? await connect(cascade) : NOTHING_CONNECTED;

  const spawned = await resolveIntegrationSpawns({
    ...scope,
    actor,
    agentManifest: holding(PLATFORM_INTEGRATION_ID),
    manifestCache,
    integrationVersions: frozen.versions,
    sandboxEgress: getEnv().SANDBOX_EGRESS,
    ...(connections.resolved ? { resolvedConnections: connections.resolved } : {}),
    servedWithoutConnection: connections.servedWithoutConnection.map((item) => item.integrationId),
  });
  const needed = spawned.dropped.find(
    ({ integrationId, reason }) => required.has(integrationId) && !BESIDE_ANOTHER_CAUSE.has(reason),
  );
  if (cascade && needed) throw await refuseSpawn(cascade, needed);
  for (const dropped of spawned.dropped) {
    const { integrationId: id } = dropped;
    if (id !== PLATFORM_INTEGRATION_ID && !leftOut.has(id))
      leftOut.set(id, leftOutOnSpawn(dropped));
  }
  for (const spec of input.restricted ? spawned.specs : []) {
    if (servedByThisInstance(spec, spawned.apiAddresses.get(spec.integrationId)))
      leftOut.set(spec.integrationId, OWN_SERVER);
  }
  // `required` or not, as for any run: a tool that is blocked degrades it.
  const unavailable = [...spawned.unavailable, ...spawned.specs.flatMap(allBlocked)];
  for (const { integrationId: id, reason } of unavailable) {
    const served = spawned.specs.some(
      (spec) => spec.integrationId === id && allBlocked(spec).length === 0,
    );
    if (id !== PLATFORM_INTEGRATION_ID && !served && !leftOut.has(id))
      leftOut.set(id, leftOutOnTools(reason));
  }

  const held = spawned.specs.filter((spec) => !leftOut.has(spec.integrationId));
  const specs = (state?.memoryEnabled ? held : withoutMemoryTools(held)).map((spec) =>
    state
      ? spec
      : {
          ...spec,
          toolAllowlist: spec.toolAllowlist?.filter((name) => !NOT_IN_A_PREVIEW.has(name)),
        },
  );
  const names = platformNames(specs, input.chatSessionId);
  // In the list's order, whatever left each out: the text moves only with what it says.
  const told = new Map<string, string>();
  for (const { id } of others) {
    const why = leftOut.get(id);
    if (typeof why === "string") told.set(id, why);
    else if (why) {
      const proposes =
        names.has("propose_settings") && (await maySomeToolBeProposed(id, manifestCache));
      told.set(id, leftOutOnConnection(why, proposes));
    }
  }
  return {
    ...connections,
    resolved: withoutLeftOut(connections.resolved, leftOut),
    specs,
    integrationVersions: frozen.versions,
    requiredIntegrationIds: required,
    sandboxWorkspace: await holdsWorkspace(specs, manifestCache),
    unavailable,
    leftOut: !assistant ? "role_preview" : !mayTake ? "no_agents_run" : told,
    names,
  };
}

interface CascadeInput extends MessageToolsInput {
  packageId: string;
  holding: () => Record<string, unknown>;
  required: ReadonlySet<string>;
  leftOut: LeftOutIntegrations;
  manifestCache: IntegrationManifestCache;
}

/**
 * The accounts of the integrations still held, on the cascade of a launch by hand. A gap or an error
 * leaves its integration out, and refuses the message when that one is required.
 */
async function connect(cascade: CascadeInput): Promise<ConnectionSnapshot> {
  const { scope, userId, packageId, holding, required, leftOut, manifestCache } = cascade;
  const actor = { type: "user", id: userId } as const;
  const { unloadable, resolution } = await resolveIntegrationReadiness({
    agentManifest: holding(),
    packageId,
    actor,
    scope,
    manifestCache,
  });
  const errors: ResolutionFieldError[] = [
    ...unloadable,
    ...resolution.errors.map(translateResolutionError),
  ];
  const refused = errors.filter((item) => required.has(integrationOf(item)));
  if (refused.length > 0) {
    throw await refuseConnections(cascade, refused);
  }
  for (const item of unloadable) leftOut.set(integrationOf(item), item);
  for (const item of [...resolution.errors, ...resolution.warnings]) {
    if (item.code === "integration_served_without_connection") continue;
    leftOut.set(item.integrationId, translateResolutionError(item));
  }
  for (const { id } of parseManifestIntegrations(holding())) {
    const alone = onlyIntegrations(holding(), new Set([id]));
    if (!(await sandboxMissingFor(alone, resolution, manifestCache))) continue;
    if (required.has(id)) naming(id, assertSandboxBackend);
    leftOut.set(id, WITHOUT_SANDBOX);
  }
  return connectionSnapshot(resolution, manifestCache);
}

/** The `409` of a launch by hand, naming `items` and what connects them. */
const refuseConnections = (
  { scope, userId, packageId, connectOffers, manifestCache }: CascadeInput,
  items: ResolutionFieldError[],
) =>
  refuseMissingConnections(
    {
      ...scope,
      packageId,
      actor: { type: "user", id: userId },
      versionRef: "draft",
      connectOffers,
      manifestCache,
    },
    items,
  );

/** Not what a required integration is refused on: a choice of its list, and another account's drop. */
const BESIDE_ANOTHER_CAUSE: ReadonlySet<DroppedIntegration["reason"]> = new Set([
  "no_tools_selected",
  "bound_set_incomplete",
]);

/** What another account, or this one connected again, repairs. */
const OF_THE_ACCOUNT: ReadonlySet<DroppedIntegration["reason"]> = new Set([
  "no_delivery",
  "remote_url_unrenderable",
]);

/** The refusal of a message whose required integration was dropped past the cascade. */
async function refuseSpawn(
  cascade: CascadeInput,
  { integrationId, reason }: DroppedIntegration,
): Promise<ApiError> {
  // An account found dead on the way is an error of the cascade by then, with what reconnects it.
  await connect(cascade);
  const message = `Integration '${integrationId}' cannot start: ${UNAVAILABLE_INTEGRATION_REASONS[reason]}.`;
  const account = OF_THE_ACCOUNT.has(reason);
  const code = account ? "needs_reconnection" : "dependency_unresolved";
  const errors = [{ field: `${INTEGRATION_FIELD}${integrationId}`, code, message }];
  return account
    ? refuseConnections(cascade, errors)
    : new ApiError({
        status: 422,
        code,
        title: "Dependency Unresolved",
        detail: message,
        errors,
      });
}

/** The field prefix of an error naming an integration, as the connection cascade writes it. */
const INTEGRATION_FIELD = "integrations.";

const integrationOf = ({ field }: { field: string }) => field.slice(INTEGRATION_FIELD.length);

/** `check`, its refusal naming the integration it is about, as a connection's does. */
function naming(id: string, check: () => unknown): void {
  try {
    check();
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    throw err.with({
      errors: [{ field: `${INTEGRATION_FIELD}${id}`, code: err.code, message: err.message }],
    });
  }
}

/** The integration a refusal of {@link resolveMessageTools} is about. */
export function refusedIntegration(err: ApiError): string | undefined {
  const item = err.fieldErrors?.find(({ field }) => field.startsWith(INTEGRATION_FIELD));
  return item && integrationOf(item);
}

/**
 * Whether this instance serves the integration: its MCP server is at `APP_URL`'s origin, or one of
 * the `apiAddresses` its `api_call` may reach is.
 */
function servedByThisInstance(
  { manifest }: IntegrationSpawnSpec,
  apiAddresses: readonly string[] = [],
): boolean {
  const own = new URL(getEnv().APP_URL).origin;
  return [manifest.server?.url, ...apiAddresses].some((address) => {
    const origin = address && URL.parse(address)?.origin;
    // The host of an allowed address may hold a wildcard.
    return !!origin && (origin === own || matchesAuthorizedUriSpec(`${origin}/`, `${own}/`));
  });
}

/** The tools `spec` selects by name when the space blocks every one of them, else none. */
function allBlocked({
  integrationId,
  toolAllowlist = [],
  blockedTools = [],
}: IntegrationSpawnSpec): UnavailableSelectedTool[] {
  return toolAllowlist.every((name) => blockedTools.includes(name))
    ? toolAllowlist.map((name) => ({ integrationId, name, reason: "blocked_in_space" }))
    : [];
}

/** The accounts of what is held; one bound to nothing keeps its verdict. */
function withoutLeftOut(
  resolved: ConnectionSnapshot["resolved"],
  leftOut: ReadonlyMap<string, unknown>,
): ConnectionSnapshot["resolved"] {
  const kept = Object.entries(resolved ?? {}).filter(
    ([id, bound]) => bound.length === 0 || !leftOut.has(id),
  );
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}

/** Whether a proposal may give tools of `id` ({@link beyondProposal}), as far as its manifest says. */
async function maySomeToolBeProposed(
  id: string,
  manifestCache: IntegrationManifestCache,
): Promise<boolean> {
  const loaded = await fetchIntegrationManifest(id, manifestCache);
  if (!loaded.ok) return false;
  const { manifest } = loaded;
  return (
    beyondProposal({
      source: sourceKindOrNone(manifest),
      tools: declaredToolNames(manifest),
      pendingTools: 0,
    }) === null
  );
}

async function holdsWorkspace(
  specs: readonly IntegrationSpawnSpec[],
  manifestCache: IntegrationManifestCache,
): Promise<boolean> {
  for (const { integrationId, sourceKind } of specs) {
    if (sourceKind !== "local") continue;
    const loaded = await fetchIntegrationManifest(integrationId, manifestCache);
    if (loaded.ok && providesWorkspace(loaded.manifest)) return true;
  }
  return false;
}

function platformNames(specs: readonly IntegrationSpawnSpec[], chatSessionId: string) {
  const message = { ofAssistant: true, messageSessionId: chatSessionId };
  const selected = specs.flatMap(({ integrationId, toolAllowlist = [], blockedTools = [] }) =>
    integrationId === PLATFORM_INTEGRATION_ID
      ? toolAllowlist.filter((name) => !blockedTools.includes(name))
      : [],
  );
  return new Set([
    ...selected.filter((name) => !runGoesWithout(message, name)),
    ...appstrateToolsOf(selected),
    ...(selected.includes(START_RUN_TOOL) ? [START_RUN_TOOL, CONTINUE_RUN_TOOL] : []),
    ...(selected.includes(ASK_USER_TOOL_NAME) ? [ASK_USER_TOOL_NAME] : []),
  ]);
}

/** `manifest` with the integrations `ids` as its only ones. */
function onlyIntegrations(
  manifest: Record<string, unknown>,
  ids: ReadonlySet<string>,
): Record<string, unknown> {
  const only = (entries: unknown) =>
    Object.fromEntries(Object.entries(asRecord(entries)).filter(([id]) => ids.has(id)));
  return {
    ...manifest,
    dependencies: { integrations: only(asRecord(manifest.dependencies).integrations) },
    integrations_configuration: only(manifest.integrations_configuration),
  };
}

// SPDX-License-Identifier: Apache-2.0

/**
 * What a message holds of its assistant's list: the platform's own tools, as its settings select
 * them, and every other integration, prepared as a launch by hand prepares them, in the person's own
 * space. One that cannot be had is left out and told (`left-out.ts`), unless it is required: the
 * message is then refused as that launch is.
 */

import { parseManifestIntegrations } from "@appstrate/core/dependencies";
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
import { mayTakeIntegrations } from "../addable-integrations.ts";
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
import {
  fetchIntegrationManifest,
  resolveRunIntegrationVersions,
  type IntegrationManifestCache,
  type ResolvedIntegrationVersionMap,
} from "../integration-service.ts";
import {
  resolveIntegrationSpawns,
  type UnavailableSelectedTool,
} from "../integration-spawn-resolver.ts";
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

/** What a new assistant holds, without the tools that act on the person's own assistant. */
const ROLE_PREVIEW = {
  ...NEW_ASSISTANT_INTEGRATIONS,
  integrations_configuration: {
    [PLATFORM_INTEGRATION_ID]: {
      tools: NEW_ASSISTANT_INTEGRATIONS.integrations_configuration[
        PLATFORM_INTEGRATION_ID
      ].tools.filter((name) => name !== "propose_settings" && name !== ASK_USER_TOOL_NAME),
    },
  },
};

export async function resolveMessageTools(input: MessageToolsInput): Promise<MessageTools> {
  const { scope, assistant } = input;
  const actor = { type: "user", id: input.userId } as const;
  const listed = assistant?.state.manifest ?? ROLE_PREVIEW;
  const mayTake = mayTakeIntegrations(input.permissions);
  const others =
    assistant && mayTake
      ? parseManifestIntegrations(listed).filter(({ id }) => id !== PLATFORM_INTEGRATION_ID)
      : [];
  const required = new Set(others.filter((entry) => entry.required).map(({ id }) => id));
  const manifestCache: IntegrationManifestCache = new Map();
  const leftOut: LeftOutIntegrations = new Map();
  /** The manifest with the integrations of `others` that are still held, and `also`. */
  const holding = (...also: string[]) =>
    onlyIntegrations(listed, [
      ...others.flatMap(({ id }) => (leftOut.has(id) ? [] : [id])),
      ...also,
    ]);

  const frozen = await resolveRunIntegrationVersions({
    agentManifest: holding(PLATFORM_INTEGRATION_ID),
    orgId: scope.orgId,
    manifestCache,
  });
  for (const pin of frozen.ok ? [] : frozen.unresolved) {
    if (pin.name === PLATFORM_INTEGRATION_ID || required.has(pin.name)) {
      naming(pin.name, () =>
        requireResolvedVersions({ ok: false, versions: frozen.versions, unresolved: [pin] }),
      );
    }
    leftOut.set(pin.name, leftOutOnVersion(pin.versionSpec));
  }

  let connections: ConnectionSnapshot = {
    resolved: null,
    integrationsUnbound: [],
    servedWithoutConnection: [],
  };
  if (assistant) {
    const { packageId } = assistant;
    const { unloadable, resolution } = await resolveIntegrationReadiness({
      agentManifest: holding(),
      packageId,
      actor,
      scope,
      manifestCache,
    });
    const errors = [...unloadable, ...resolution.errors.map(translateResolutionError)];
    const refused = errors.filter((item) => required.has(integrationOf(item)));
    if (refused.length > 0) {
      throw await refuseMissingConnections(
        {
          ...scope,
          packageId,
          actor,
          versionRef: "draft",
          connectOffers: input.connectOffers,
          manifestCache,
        },
        refused,
      );
    }
    const gaps = resolution.warnings
      .filter(({ code }) => code !== "integration_served_without_connection")
      .map(translateResolutionError);
    for (const item of [...errors, ...gaps]) {
      leftOut.set(integrationOf(item), leftOutOnConnection(item));
    }
    for (const { id } of others) {
      if (leftOut.has(id)) continue;
      const alone = onlyIntegrations(listed, [id]);
      if (!(await sandboxMissingFor(alone, resolution, manifestCache))) continue;
      if (required.has(id)) naming(id, assertSandboxBackend);
      leftOut.set(id, WITHOUT_SANDBOX);
    }
    connections = await connectionSnapshot(resolution, manifestCache);
  }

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
  for (const dropped of spawned.dropped) {
    const { integrationId: id, reason } = dropped;
    if (required.has(id) && reason !== "no_tools_selected") {
      naming(id, () => {
        throw new ApiError({
          status: 422,
          code: "dependency_unresolved",
          title: "Dependency Unresolved",
          detail: `Integration '${id}' cannot start: ${UNAVAILABLE_INTEGRATION_REASONS[reason]}.`,
        });
      });
    }
    leftOut.set(id, leftOutOnSpawn(dropped));
  }
  for (const spec of input.restricted ? spawned.specs : []) {
    if (servedByThisInstance(spec, spawned.apiAddresses.get(spec.integrationId))) {
      leftOut.set(spec.integrationId, OWN_SERVER);
    }
  }
  // `required` or not, as for any run: a tool that is blocked degrades it.
  const unavailable = [...spawned.unavailable, ...spawned.specs.flatMap(allBlocked)];
  for (const { integrationId: id, reason } of unavailable) {
    const served = spawned.specs.some(
      (spec) => spec.integrationId === id && allBlocked(spec).length === 0,
    );
    if (id !== PLATFORM_INTEGRATION_ID && !served && !leftOut.has(id)) {
      leftOut.set(id, leftOutOnTools(reason));
    }
  }

  const held = spawned.specs.filter((spec) => !leftOut.has(spec.integrationId));
  const specs = assistant?.state.memoryEnabled ? held : withoutMemoryTools(held);
  return {
    ...connections,
    specs,
    integrationVersions: frozen.versions,
    requiredIntegrationIds: required,
    sandboxWorkspace: await holdsWorkspace(specs, manifestCache),
    unavailable,
    leftOut: !assistant
      ? "role_preview"
      : !mayTake
        ? "no_agents_run"
        : // In the list's order, whatever left each out: the text moves only with what it says.
          new Map(others.flatMap(({ id }) => (leftOut.has(id) ? [[id, leftOut.get(id)!]] : []))),
    names: platformNames(specs, input.chatSessionId),
  };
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

/** Whether its MCP server, or an address its `api_call` may reach, is this instance's. */
function servedByThisInstance(
  { manifest }: IntegrationSpawnSpec,
  apiAddresses: readonly string[] = [],
): boolean {
  const own = new URL(getEnv().APP_URL).origin;
  // The host of an allowed address may hold a wildcard.
  return [manifest.server?.url ?? "", ...apiAddresses].some((address) =>
    matchesAuthorizedUriSpec(`${URL.parse(address)?.origin}/`, `${own}/`),
  );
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
  ids: readonly string[],
): Record<string, unknown> {
  const only = (entries: unknown) =>
    Object.fromEntries(Object.entries(asRecord(entries)).filter(([id]) => ids.includes(id)));
  return {
    ...manifest,
    dependencies: { integrations: only(asRecord(manifest.dependencies).integrations) },
    integrations_configuration: only(manifest.integrations_configuration),
  };
}

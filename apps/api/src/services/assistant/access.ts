// SPDX-License-Identifier: Apache-2.0

/** What a definition gives the assistant, in a message or a scheduled run: integrations, tools, accounts. */

import { API_METHODS, apiMethodAllowed, type ApiAccess } from "@appstrate/core/api-access";
import {
  parseManifestIntegrations,
  type ManifestIntegrationEntry,
} from "@appstrate/core/dependencies";
import {
  getApiCallConfigs,
  PLATFORM_INTEGRATION_ID,
  resolveEffectiveToolSelection,
  type ConnectionOverrides,
  type ConnectionResolutionError,
  type ConnectionResolutionWarning,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import { isLookupTool } from "@appstrate/core/mcp-presentation";
import { resolveConnectionsForRun, toLaunchOverrides } from "../integration-connection-resolver.ts";
import { readIntegrationIdentities } from "../integration-service.ts";
import { loadEffectiveToolCatalog } from "../integration-tool-catalog.ts";
import { seedPinnedIntegrationManifests } from "../run-integration-versions.ts";
import type { FiringAgent } from "../schedule-writes.ts";
import type { Assistant } from "./assistant.ts";

export interface IntegrationAccess {
  id: string;
  display_name: string;
  tools: { name: string; writes: boolean }[];
  /** The limit on its direct API calls, when it has one. */
  api_access: ApiAccess | null;
  accounts: { id: string; label: string; account_id: string }[];
}

const READ_METHODS: NonNullable<ApiAccess["methods"]> = ["GET", "HEAD"];
const WRITE_METHODS = API_METHODS.filter((method) => !READ_METHODS.includes(method));

/** `current` narrowed to reads, or given back its writes; the addresses it is limited to stay. */
export function apiAccessFor(
  access: "read" | "write",
  current: ApiAccess | undefined,
): ApiAccess | undefined {
  const uris = current?.uris ? { uris: current.uris } : undefined;
  return access === "read" ? { methods: READ_METHODS, ...uris } : uris;
}

/**
 * The tools of an integration that may be used in the assistant's space, each with whether it can
 * change something. Only a tool that says it reads is taken to read.
 */
async function usableTools(
  { scope }: Assistant,
  manifest: IntegrationManifest,
  { id, api_access }: Pick<ManifestIntegrationEntry, "id" | "api_access">,
  connectionIds: readonly string[],
): Promise<Map<string, boolean>> {
  const { catalog, snapshots } = await loadEffectiveToolCatalog({
    ...scope,
    packageId: id,
    manifest,
    connectionIds: [...connectionIds, null],
  });
  const callWrites = WRITE_METHODS.some((method) => apiMethodAllowed(api_access, method));
  const apiCalls = getApiCallConfigs(manifest);
  const writes = (name: string): boolean => {
    if (apiCalls.some(({ toolName }) => toolName === name)) return callWrites;
    if (apiCalls.some(({ uploadToolName }) => uploadToolName === name)) return true;
    const listed = snapshots.flatMap(({ tools }) => tools.filter((tool) => tool.name === name));
    return listed.length === 0 || listed.some(({ definition }) => !isLookupTool(definition ?? {}));
  };
  return new Map(
    catalog
      .filter(({ status }) => status === "available")
      .map(({ name }) => [name, writes(name)] as const),
  );
}

export interface AssistantAccess {
  /** By integration id; the platform's own is left out: it is no account of the person. */
  integrations: Map<string, IntegrationAccess>;
  /** Every tool each integration could give, selected or not. */
  usable: Map<string, Map<string, boolean>>;
  errors: ConnectionResolutionError[];
  warnings: ConnectionResolutionWarning[];
}

/** What a run of `agent` would hold, launched now with `connections` over the saved choices. */
export async function readAccess(
  assistant: Assistant,
  { agent, activating }: Pick<FiringAgent, "agent" | "activating">,
  connections: ConnectionOverrides | null,
): Promise<AssistantAccess> {
  const { orgId } = assistant.scope;
  const manifestCache = await seedPinnedIntegrationManifests({
    agent,
    orgId,
    dependencyOverrides: null,
  });
  const agentManifest = agent.manifest as unknown as Record<string, unknown>;
  const launchOverrides = toLaunchOverrides(connections, "schedule_override");
  const entries = parseManifestIntegrations(agentManifest).filter(
    ({ id }) => id !== PLATFORM_INTEGRATION_ID,
  );
  const [{ resolved, errors, warnings }, identities] = await Promise.all([
    resolveConnectionsForRun({
      agentManifest,
      packageId: agent.id,
      actor: { type: "user", id: assistant.userId },
      scope: assistant.scope,
      ...(launchOverrides ? { launchOverrides } : {}),
      noFallback: false,
      activating,
      manifestCache,
    }),
    readIntegrationIdentities(
      orgId,
      entries.map(({ id }) => id),
    ),
  ]);

  const integrations: AssistantAccess["integrations"] = new Map();
  const usable: AssistantAccess["usable"] = new Map();
  for (const entry of entries) {
    const accounts = resolved[entry.id] ?? [];
    const cached = await manifestCache.get(entry.id);
    const manifest = cached?.ok ? cached.manifest : undefined;
    const tools = manifest
      ? await usableTools(
          assistant,
          manifest,
          entry,
          accounts.map(({ connectionId }) => connectionId),
        )
      : new Map<string, boolean>();
    const selection = manifest ? resolveEffectiveToolSelection(entry.tools, manifest) : entry.tools;
    const names = selection === "*" ? [...tools.keys()] : (selection ?? []);
    usable.set(entry.id, tools);
    integrations.set(entry.id, {
      id: entry.id,
      display_name: identities.get(entry.id)?.display_name ?? entry.id,
      // Selected but not usable today: named, as what it could do once it is.
      tools: names.map((name) => ({ name, writes: tools.get(name) ?? true })),
      api_access: entry.api_access ?? null,
      accounts: accounts.map(({ connectionId, label, accountId }) => ({
        id: connectionId,
        label,
        account_id: accountId,
      })),
    });
  }
  return { integrations, usable, errors, warnings };
}

// SPDX-License-Identifier: Apache-2.0

/** What a message holds of the platform's own tools: what its assistant's settings select. */

import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import { asRecord } from "@appstrate/core/safe-json";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { getEnv } from "@appstrate/env";
import type { SpaceScope } from "../../lib/scope.ts";
import type { LoadedPackage } from "../../types/index.ts";
import { withoutMemoryTools } from "../agent-memory.ts";
import { NEW_ASSISTANT_INTEGRATIONS } from "../assistant/assistant.ts";
import type { AssistantState } from "../assistant/settings.ts";
import type {
  IntegrationManifestCache,
  ResolvedIntegrationVersionMap,
} from "../integration-service.ts";
import { resolveIntegrationSpawns } from "../integration-spawn-resolver.ts";
import { freezeRunSpawnDependencies } from "../run-integration-versions.ts";
import { appstrateToolsOf } from "../run-loop/tool-sources/appstrate-source.ts";
import { runGoesWithout } from "../run-tools-mcp.ts";
import { CONTINUE_RUN_TOOL, START_RUN_TOOL } from "./run-tools.ts";

export interface MessageTools {
  specs: IntegrationSpawnSpec[];
  integrationVersions: ResolvedIntegrationVersionMap;
  /** The tools held, by the name their server gives each, whoever serves them. */
  names: ReadonlySet<string>;
}

/** The person's own, which a role preview brings nothing of. */
const NOT_IN_A_PREVIEW: ReadonlySet<string> = new Set(["propose_settings", ASK_USER_TOOL_NAME]);

/**
 * The tools of a message of the assistant `state` in its owner's personal space, resolved as a
 * run's are; `null`: a role preview, which holds what a new assistant does.
 */
export async function resolveMessageTools(
  { orgId, spaceId }: SpaceScope,
  userId: string,
  chatSessionId: string,
  state: AssistantState | null,
): Promise<MessageTools> {
  const agentManifest = platformAlone(state?.manifest ?? NEW_ASSISTANT_INTEGRATIONS);
  const manifestCache: IntegrationManifestCache = new Map();
  const integrationVersions = await freezeRunSpawnDependencies({
    agent: { manifest: agentManifest as LoadedPackage["manifest"] },
    orgId,
    manifestCache,
  });
  const resolved = await resolveIntegrationSpawns({
    orgId,
    spaceId,
    actor: { type: "user", id: userId },
    agentManifest,
    manifestCache,
    integrationVersions,
    sandboxEgress: getEnv().SANDBOX_EGRESS,
  });
  const specs = (state?.memoryEnabled ? resolved.specs : withoutMemoryTools(resolved.specs)).map(
    (spec) =>
      state
        ? spec
        : {
            ...spec,
            toolAllowlist: spec.toolAllowlist?.filter((name) => !NOT_IN_A_PREVIEW.has(name)),
          },
  );
  const message = { ofAssistant: true, messageSessionId: chatSessionId };
  const selected = specs.flatMap(({ toolAllowlist = [], blockedTools = [] }) =>
    toolAllowlist.filter((name) => !blockedTools.includes(name)),
  );
  return {
    specs,
    integrationVersions,
    names: new Set([
      ...selected.filter((name) => !runGoesWithout(message, name)),
      ...appstrateToolsOf(selected),
      ...(selected.includes(START_RUN_TOOL) ? [START_RUN_TOOL, CONTINUE_RUN_TOOL] : []),
      ...(selected.includes(ASK_USER_TOOL_NAME) ? [ASK_USER_TOOL_NAME] : []),
    ]),
  };
}

/** `manifest` with the platform's integration as its only one. */
function platformAlone(manifest: Record<string, unknown>): Record<string, unknown> {
  const only = (entries: unknown) =>
    Object.fromEntries(
      Object.entries(asRecord(entries)).filter(([id]) => id === PLATFORM_INTEGRATION_ID),
    );
  return {
    ...manifest,
    dependencies: { integrations: only(asRecord(manifest.dependencies).integrations) },
    integrations_configuration: only(manifest.integrations_configuration),
  };
}

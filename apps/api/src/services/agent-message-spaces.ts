// SPDX-License-Identifier: Apache-2.0

/** In which spaces a person may open a conversation with an agent by writing it a first message. */

import { and, eq, inArray, not, or, sql } from "drizzle-orm";
import { readAgentMessage } from "@appstrate/core/agent-message";
import { chatActsIn } from "@appstrate/core/chat-contract";
import { asJSONSchemaObject } from "@appstrate/core/form";
import { canRunAgents } from "@appstrate/core/permissions";
import { asRecord } from "@appstrate/core/safe-json";
import { db } from "@appstrate/db/client";
import { packageDistTags, packages, packageVersions } from "@appstrate/db/schema";
import type { AgentManifest } from "../types/index.ts";
import { holdsHomeAuthority, type PackageAccessSpace } from "../lib/package-access.ts";
import { orgOrSystemFilter } from "../lib/package-helpers.ts";
import { latestTagJoin, parseVersionAgentManifest } from "./agent-version-resolver.ts";
import { ofAssistantSql } from "./assistant/lock.ts";
import { imposedInputFits } from "./input-settings.ts";
import {
  declaredIntegrations,
  refusedWhateverConnected,
} from "./integration-connection-resolver.ts";
import { skillsAvailable } from "./package-catalog.ts";
import { resolvePackageSettings, settingLevelsIn, type SettingLevels } from "./package-settings.ts";
import type { RequestedAgent } from "./request-resolution.ts";
import { agentTakesMessage } from "./run-message.ts";
import { activePackagesBySpace } from "./space-packages.ts";

/**
 * Per agent id, those of its `spaceIds` (where it is active) where the person may write it a first
 * message, in their order. An agent is left out of a space where its launch would be refused for a
 * reason they cannot cure themselves; a missing account, model or credit is theirs to cure.
 * `accessible`: the person's spaces, with what they hold in each. The number of queries depends on
 * neither the agents nor the spaces.
 */
export async function agentMessageSpaces(
  orgId: string,
  agents: readonly { id: string; spaceIds: readonly string[] }[],
  accessible: readonly PackageAccessSpace[],
): Promise<Map<string, string[]>> {
  const talksIn = new Set(
    accessible
      .filter(
        ({ permissions }) =>
          canRunAgents((permission) => permissions.has(permission)) && chatActsIn([...permissions]),
      )
      .map((space) => space.id),
  );
  const open = new Map(
    agents.map(({ id, spaceIds }) => [id, spaceIds.filter((spaceId) => talksIn.has(spaceId))]),
  );
  const launched = await launchedDefinitions(
    orgId,
    [...open].flatMap(([id, spaceIds]) => (spaceIds.length > 0 ? id : [])),
    accessible,
  );
  if (launched.length === 0) return new Map();
  const spaceIds = [...new Set(launched.flatMap((agent) => open.get(agent.id)!))];
  const [settings, skills, integrations] = await Promise.all([
    settingLevelsIn(
      orgId,
      launched.map((agent) => agent.id),
      spaceIds,
    ),
    skillsAvailable(launched, orgId, spaceIds),
    declaredIntegrations(
      launched.map((agent) => agent.manifest),
      orgId,
    ),
  ]);
  const active = await activePackagesBySpace(
    orgId,
    integrations.flatMap(({ requirements }) => requirements.map((req) => req.integrationId)),
    spaceIds,
    "integration",
  );
  return new Map(
    launched.map((agent, i) => [
      agent.id,
      open
        .get(agent.id)!
        .filter(
          (spaceId) =>
            takesFirstMessage(agent, settings(agent.id, spaceId)) &&
            skills(agent, spaceId) &&
            !refusedWhateverConnected(integrations[i]!, spaceId, active.get(spaceId)!),
        ),
    ]),
  );
}

/** The agent takes it, and each value the settings impose beside it is still valid. */
function takesFirstMessage(
  agent: RequestedAgent["agent"],
  { space, organization }: SettingLevels,
): boolean {
  const settings = resolvePackageSettings(space, organization);
  const schema = asJSONSchemaObject(agent.manifest.input?.schema ?? {});
  return (
    agentTakesMessage({ agent, settings }, { newRequest: true, continuesRun: false }) &&
    imposedInputFits(schema, settings.locked, settings.values)
  );
}

/**
 * What a launch from the agent's page runs of each of `ids`: its draft for who may write it and for
 * a system agent, else its latest published version. Left out: an agent with none, one that takes no
 * message or has no instructions, and a personal assistant. Only a draft's instructions are read:
 * no version is published without.
 */
async function launchedDefinitions(
  orgId: string,
  ids: readonly string[],
  accessible: readonly PackageAccessSpace[],
): Promise<{ id: string; homeSpaceId: string | null; manifest: AgentManifest }[]> {
  if (ids.length === 0) return [];
  const writableHomes = accessible
    .filter(({ id }) => holdsHomeAuthority({ homeSpaceId: id }, [...accessible], "agents:write"))
    .map((space) => space.id);
  const runsDraft = or(
    eq(packages.source, "system"),
    inArray(packages.homeSpaceId, writableHomes),
  )!;
  const rows = await db
    .select({
      id: packages.id,
      homeSpaceId: packages.homeSpaceId,
      draft: sql<unknown>`CASE WHEN ${runsDraft} THEN ${packages.draftManifest} END`,
      published: sql<unknown>`CASE WHEN ${runsDraft} THEN NULL ELSE ${packageVersions.manifest} END`,
    })
    .from(packages)
    .leftJoin(packageDistTags, latestTagJoin(packages.id))
    .leftJoin(packageVersions, eq(packageVersions.id, packageDistTags.versionId))
    .where(
      and(
        inArray(packages.id, [...ids]),
        orgOrSystemFilter(orgId),
        sql`CASE WHEN ${runsDraft} THEN ${packages.draftContent} ~ '\\S' ELSE true END`,
        not(ofAssistantSql(packages.id)),
      ),
    );
  return rows.flatMap(({ id, homeSpaceId, draft, published }) => {
    const manifest = draft
      ? (asRecord(draft) as AgentManifest)
      : parseVersionAgentManifest(id, published);
    return manifest && readAgentMessage(manifest) ? [{ id, homeSpaceId, manifest }] : [];
  });
}

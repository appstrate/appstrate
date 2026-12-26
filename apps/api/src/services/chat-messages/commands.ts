// SPDX-License-Identifier: Apache-2.0

/**
 * What `GET /api/orgs/:orgId/chat/commands` answers: the composer's `/` menu, read as an MCP
 * client reads the platform server (`skills/list`, `prompts/list`) over one connection of the
 * caller's own, closed before the answer. A server that cannot be reached is a 502; a half that
 * fails to read is left empty, as the turn tolerates it.
 */

import { readAgentPromptMeta, type AppstrateMcpClient } from "@appstrate/mcp-transport";
import { badGateway } from "@appstrate/core/api-errors";
import { logger } from "../../lib/logger.ts";
import { withCallerClient } from "./platform-connection.ts";
import { readSkillsOver } from "./skills-reading.ts";
import type {
  ChatAgentCommand,
  ChatCommands,
  ChatSkillCommand,
  CatalogueSource,
} from "@appstrate/shared-types/chat/commands";

export async function readChatCommands(
  openCaller: (signal: AbortSignal) => Promise<AppstrateMcpClient>,
  opts: {
    /** `skills:read`: without it the skills half is empty, whatever the server would list. */
    readsSkills: boolean;
    /** See `turnUsesDrafts`. */
    drafts: boolean;
  },
): Promise<ChatCommands> {
  return withCallerClient(
    openCaller,
    async (client, signal) => {
      const unavailable: CatalogueSource[] = [];
      const [skills, agents] = await Promise.all([
        opts.readsSkills
          ? readSkillsOver(client, signal, {
              catalogue: true,
              drafts: opts.drafts,
              read: [],
            }).then(({ catalogue, unavailable: missing }) => {
              if (missing) unavailable.push(...missing);
              return catalogue.map((skill): ChatSkillCommand => ({
                id: skill.packageId,
                name: skill.name,
                description: skill.description,
                version: skill.version,
                bytes: skill.bytes,
              }));
            })
          : [],
        client.listPrompts({ signal }).then(
          ({ prompts }) =>
            prompts.flatMap((prompt): ChatAgentCommand[] => {
              // The platform server always sets the meta; without it the agent has no id to seed
              // its colour from, so it is left out rather than drawn under a made-up identity.
              const meta = readAgentPromptMeta(prompt._meta);
              if (!meta) {
                logger.warn("agent prompt without a valid agent meta — left out", {
                  prompt: prompt.name,
                });
                return [];
              }
              return [
                {
                  name: prompt.name,
                  title: prompt.title ?? prompt.name,
                  description: prompt.description ?? "",
                  packageId: meta.packageId,
                  spaceId: meta.spaceId,
                  icon: meta.icon,
                  color: meta.color,
                  integrations: meta.integrations,
                },
              ];
            }),
          (err: unknown) => {
            logger.warn("prompts/list failed — the composer's agents left empty", {
              err: String(err),
            });
            unavailable.push("agents");
            return [];
          },
        ),
      ]);
      return { skills, agents, ...(unavailable.length && { unavailable: unavailable.sort() }) };
    },
    (err) => {
      // An unreachable server is not "nothing to offer": the composer must not read it as such.
      logger.warn("commands connection unavailable", { err: String(err) });
      throw badGateway("The platform's MCP server could not be reached.");
    },
  );
}

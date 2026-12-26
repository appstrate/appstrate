// SPDX-License-Identifier: Apache-2.0

/** What a message is told of its spaces and skills, read as its author before it is written. */

import type { ReachableSpaceGrant } from "@appstrate/core/module";
import type { SkillContent } from "@appstrate/shared-types/chat/skills";
import { turnUsesDrafts } from "@appstrate/shared-types/chat/turn-permissions";
import type { Conversation } from "./conversation.ts";
import { withCallerClient, type OpenCaller } from "./platform-connection.ts";
import { resolveMessageSkills, type MessageSkills } from "./prompt.ts";
import type { Reach } from "./reach.ts";
import { readPreamble, readSkillsOver, type CatalogueSkill } from "./skills-reading.ts";
import {
  formatSpaceDetails,
  MAX_DETAIL_SPACES,
  orderDetailSpaces,
  type DetailSpace,
} from "./space-details.ts";

export interface Surroundings {
  skills: MessageSkills;
  /** The skills are the author's drafts where they have one (`turnUsesDrafts`). */
  drafts: boolean;
  /** `null`: the conversation offers no skill to choose from. */
  catalogue: readonly CatalogueSkill[] | null;
  /** What the detailed spaces hold (`formatSpaceDetails`). */
  details: string;
}

export async function readSurroundings(input: {
  conversation: Pick<Conversation, "selection" | "spaceId" | "touched">;
  reach: Reach;
  /** The skills the assistant always has. */
  own: readonly string[];
  /** The skills the conversation's messages name. */
  cited: readonly string[];
  /** The author asked for the details of every space. */
  allSpaces: boolean;
  /** Opens a connection of the author's over `spaces`. */
  openCaller: (spaces: readonly { id: string }[]) => OpenCaller;
}): Promise<Surroundings> {
  const { conversation, reach, own, cited, openCaller } = input;
  const { selection } = conversation;
  const { spaces, capabilities, personalSpaceId } = reach;
  const readable = detailedSpaces(conversation, reach, input.allSpaces);
  const drafts = turnUsesDrafts(reach.callerPermissions);
  // The assistant's skills live where its owner put them, also outside the space a conversation is
  // limited to: a procedure, read as its owner reads it, is no act in a space.
  const elsewhere =
    own.length > 0 && personalSpaceId && !spaces.some((space) => space.id === personalSpaceId)
      ? [...spaces, { id: personalSpaceId }]
      : null;
  const [read, ownContents] = await Promise.all([
    readPreamble(
      openCaller(spaces),
      {
        catalogue: capabilities.readsSkills && selection.skillDiscovery,
        drafts,
        read: [...new Set([...(elsewhere ? [] : own), ...selection.pinnedSkills, ...cited])],
      },
      readable.slice(0, MAX_DETAIL_SPACES),
    ),
    elsewhere
      ? withCallerClient<Awaited<ReturnType<OpenCaller>>, Map<string, SkillContent | null>>(
          openCaller(elsewhere),
          async (client, signal) =>
            (await readSkillsOver(client, signal, { catalogue: false, drafts, read: own }))
              .contents,
          () => new Map(own.map((id) => [id, null])),
        )
      : [],
  ]);
  return {
    skills: resolveMessageSkills(
      { own, selection, cited },
      new Map([...read.contents, ...ownContents]),
      capabilities,
    ),
    drafts,
    catalogue: selection.skillDiscovery ? read.catalogue : null,
    details: formatSpaceDetails(read.details, Math.max(0, readable.length - MAX_DETAIL_SPACES)),
  };
}

/**
 * The spaces to detail, by priority: the origin space, the author's own, those the conversation
 * touched, and the others only when asked for. Detailing one records nothing: it lists what the
 * author can use there.
 */
function detailedSpaces(
  { spaceId, touched }: Pick<Conversation, "spaceId" | "touched">,
  { spaces, permissions, personalSpaceId }: Reach,
  all: boolean,
): DetailSpace[] {
  const priority = [spaceId, personalSpaceId, ...touched];
  const ceiling = new Set(permissions);
  const holds = (space: ReachableSpaceGrant, permission: string) =>
    ceiling.has(permission) && space.permissions.includes(permission);
  return orderDetailSpaces(
    all ? spaces : spaces.filter((space) => priority.includes(space.id)),
    priority,
  )
    .map((space) => ({
      id: space.id,
      name: space.name,
      integrations: holds(space, "integrations:read"),
      agents: holds(space, "agents:run"),
    }))
    .filter((space) => space.integrations || space.agents);
}

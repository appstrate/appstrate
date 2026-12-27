// SPDX-License-Identifier: Apache-2.0

/** Where a message may act for its author, what it may do there, and as whom it is read for. */

import { touchSessionSpaces } from "@appstrate/db/conversation-spaces";
import { forbidden } from "@appstrate/core/api-errors";
import { parseFileUri } from "@appstrate/core/file-uri";
import type { ReachableSpaceGrant } from "@appstrate/core/module";
import { turnCapabilities, type TurnCapabilities } from "@appstrate/shared-types/chat/capabilities";
import { actingSpaces } from "@appstrate/shared-types/chat/conversation-spaces";
import { callerGrants, turnPermissions } from "@appstrate/shared-types/chat/turn-permissions";
import { openConversationBearer, type RunBearer } from "../../lib/run-bearer.ts";
import { requireAttributableRun } from "../state/runs.ts";
import type { MessageAuthor } from "./author.ts";
import { fileSpaceId, type Conversation } from "./conversation.ts";
import { askedOfConversation } from "./agent-answer.ts";
import { lastAgentRuns } from "./owed-runs.ts";
import type { TurnSpaces } from "./turn-spaces.ts";

export interface Reach {
  /** The space the conversation was opened in, while its author can act there. */
  origin?: ReachableSpaceGrant;
  /** Limited to its origin space, then the only one of `spaces`. */
  restricted: boolean;
  spaces: ReachableSpaceGrant[];
  /** The author's own space; `null` under a role preview, which acts as nobody. */
  personalSpaceId: string | null;
  /** The author's grants over `spaces`, before the conversation's own settings. */
  callerPermissions: ReadonlySet<string>;
  permissions: string[];
  capabilities: TurnCapabilities;
}

/** What `author` reaches in a conversation; one that can act nowhere is refused. */
export function reachOf(
  author: Pick<MessageAuthor, "reachable" | "orgHalf">,
  { spaceId, restricted, selection }: Pick<Conversation, "spaceId" | "restricted" | "selection">,
): Reach {
  const acting = actingSpaces(author.reachable);
  const origin = acting.find((space) => space.id === spaceId);
  if (restricted && !origin) {
    throw forbidden(
      "This conversation is limited to its origin space, where you can no longer act.",
    );
  }
  const spaces = restricted && origin ? [origin] : acting;
  if (spaces.length === 0) throw forbidden("You can act in no space of this organization.");
  const callerPermissions = callerGrants(spaces, restricted, author.orgHalf);
  const permissions = turnPermissions(callerPermissions, selection);
  return {
    ...(origin ? { origin } : {}),
    restricted,
    spaces,
    personalSpaceId: author.reachable.find((space) => space.personal)?.id ?? null,
    callerPermissions,
    permissions,
    capabilities: turnCapabilities((permission) => permissions.includes(permission), spaces),
  };
}

/**
 * The credential of what the platform reads as the author, before a message has a run and for the
 * composer: their own rights over `spaces`, and no conversation to record anything on. For the
 * request the author was read for, which closes it.
 */
export function openAuthorBearer(
  { user, org, viewAs, persona }: Pick<MessageAuthor, "user" | "org" | "viewAs" | "persona">,
  { origin, restricted, callerPermissions }: Reach,
  spaces: readonly { id: string }[],
): RunBearer {
  const spaceIds = spaces.map((space) => space.id);
  return openConversationBearer({
    run: null,
    ceiling: {
      permissions: [...callerPermissions],
      spaceIds: restricted ? spaceIds : null,
      chatSessionId: null,
      ...(viewAs !== undefined ? { viewAs } : {}),
    },
    orgId: org.id,
    spaceId: origin?.id ?? null,
    user,
    conversationSpaces: spaceIds,
    judged: persona ? { persona } : {},
  });
}

/**
 * What the message's tools read and record of its conversation. Each space it acts in is recorded
 * (`touchSessionSpaces`): the one a call names, or a file `read_resource` reads belongs to, before
 * the call; the ones a search found something in, before its result is given. A skill is a
 * procedure, not data: showing one touches no space.
 */
export function turnSpacesOf(
  conversation: { orgId: string; sessionId: string; userId: string; originSpaceId: string | null },
  { origin, spaces, permissions, personalSpaceId }: Reach,
): TurnSpaces {
  const { orgId, sessionId, userId, originSpaceId } = conversation;
  const ceiling = new Set(permissions);
  return {
    spaces: spaces.map((space) => ({
      ...space,
      permissions: space.permissions.filter((permission) => ceiling.has(permission)),
    })),
    ...(origin ? { originSpaceId: origin.id } : {}),
    touch: async (spaceId) => {
      await touchSessionSpaces({ id: sessionId, orgId, userId, originSpaceId }, [spaceId]);
    },
    fileSpace: async (uri) => {
      const fileId = parseFileUri(uri);
      return fileId
        ? fileSpaceId(orgId, fileId, { chatSessionId: sessionId, personalSpaceId })
        : undefined;
    },
    lastRuns: (agent) => lastAgentRuns({ orgId, sessionId }, agent),
    asked: (runId) => askedOfConversation({ orgId, sessionId }, runId),
    requireInFlight: (runId) => requireAttributableRun({ orgId, runId }),
  };
}

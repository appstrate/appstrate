// SPDX-License-Identifier: Apache-2.0

/** Which spaces a conversation is opened, created and acted in, from what its person reaches. */

import { invalidRequest } from "@appstrate/core/api-errors";
import { chatActsIn } from "@appstrate/core/chat-contract";
import type { ReachableSpaceGrant } from "@appstrate/core/module";
import { canReadRuns } from "@appstrate/core/permissions";
import { isForeignKeyViolation } from "@appstrate/db/errors";

/** The spaces of `spaces` whose effective set grants `permission`. */
export function spacesHolding(
  spaces: readonly ReachableSpaceGrant[],
  permission: string,
): ReachableSpaceGrant[] {
  return spaces.filter((space) => space.permissions.includes(permission));
}

/** The ids of the spaces whose set grants `chat:read`: the spaces a conversation is opened in. */
export function readableSpaceIds(reachable: readonly ReachableSpaceGrant[]): string[] {
  return spacesHolding(reachable, "chat:read").map((space) => space.id);
}

/** The ids of the spaces whose set reads runs, which a conversation with an agent also asks for. */
export function runReadableSpaceIds(reachable: readonly ReachableSpaceGrant[]): string[] {
  return reachable
    .filter((space) => canReadRuns((permission) => space.permissions.includes(permission)))
    .map((space) => space.id);
}

/**
 * The spaces a conversation's turn may act in: those of the caller's reach where
 * they hold `chat:write` (the turn is theirs to run), `chat:read` (the conversation must stay
 * openable for them once the space is touched) and `mcp:read` (the tools can name it). The
 * one set behind the spaces the prompt and the tools advertise, the spaces a call may touch,
 * the bearer's ceiling and space allowlist, the attachments and the skills read; a space
 * outside it is neither listed nor acted in. Visibility of a conversation stays `chat:read`.
 */
export function actingSpaces(spaces: readonly ReachableSpaceGrant[]): ReachableSpaceGrant[] {
  return spaces.filter((space) => chatActsIn(space.permissions));
}

/** Whether `spaceId` is one of the acting set: the single test behind every "can still act there". */
export function canActIn(
  reachable: readonly ReachableSpaceGrant[],
  spaceId: string | null | undefined,
): boolean {
  return spaceId != null && actingSpaces(reachable).some((space) => space.id === spaceId);
}

/**
 * The origin space and limit a conversation is created with (`spaceId`, `restricted` of the
 * session creation or of the turn that lazily creates it). The space must be one of the
 * acting set, and the limit needs a space: a 400 naming the field otherwise.
 */
export function conversationOrigin(
  reachable: readonly ReachableSpaceGrant[],
  input: { spaceId?: string; restricted?: boolean },
): { spaceId: string; restricted: boolean } | undefined {
  if (input.spaceId === undefined) {
    if (input.restricted) throw invalidRequest("restricted needs a spaceId", "restricted");
    return undefined;
  }
  if (!canActIn(reachable, input.spaceId)) {
    throw invalidRequest("spaceId must be a space this conversation can act in", "spaceId");
  }
  return { spaceId: input.spaceId, restricted: input.restricted === true };
}

/**
 * Runs a write that sets a conversation's origin space, checked in the acting set before it:
 * the space deleted in between refuses the write on its foreign key, answered as the same 400
 * naming `spaceId` the check gives.
 */
export async function writingOriginSpace<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!isForeignKeyViolation(error, "chat_sessions_space_id_org_id_fk")) throw error;
    throw invalidRequest("spaceId must be a space this conversation can act in", "spaceId");
  }
}

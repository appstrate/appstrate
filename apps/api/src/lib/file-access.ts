// SPDX-License-Identifier: Apache-2.0

import type { Context } from "hono";
import type { AppEnv } from "../types/index.ts";
import { FILE_CONTENT_GRANT, type FileAccess } from "../services/files.ts";
import { messageReader } from "./named-run.ts";
import { issuingRun } from "./run-bearer.ts";
import { callerPermissions, ceilingAllows, type SpaceGrant } from "./permissions.ts";
import { callerReachableSpaces } from "./reachable-spaces.ts";
import { personaFor } from "./view-as.ts";

/**
 * The {@link FileAccess} of a request (run inputs, the MCP file tools, the REST doors by id and the
 * lists): its set in each space it reaches (`callerReachableSpaces`), and the issuing chat conversation, never
 * under a role preview, and only when the ceiling admits `files:read` (the bearer of a limited
 * turn holds no grant where its uploads live). A space the request entered keeps the request's own
 * set: an end-user has no reach, and one impersonated through an API key reaches with its
 * creator's role.
 */
export async function requestFileAccess(c: Context<AppEnv>): Promise<FileAccess> {
  const orgId = c.get("orgId");
  const entered = c.get("space")?.id;
  const reach = await callerReachableSpaces(c, orgId);
  return fileAccessWithGrants(c, orgId, [
    ...(entered ? [{ spaceId: entered, permissions: callerPermissions(c) }] : []),
    ...reach
      .filter((space) => space.id !== entered)
      .map((space) => ({ spaceId: space.id, permissions: space.permissions })),
  ]);
}

/**
 * The {@link FileAccess} of a request under `grants` it already resolved, with the issuing chat
 * conversation under the same rule as {@link requestFileAccess}.
 */
export function fileAccessWithGrants(
  c: Context<AppEnv>,
  orgId: string,
  grants: readonly SpaceGrant[],
): FileAccess {
  const conversationId =
    personaFor(c, orgId) || !ceilingAllows(c, FILE_CONTENT_GRANT)
      ? null
      : issuingRun(c)?.message?.chatSessionId;
  return {
    grants,
    ...(conversationId ? { conversationId } : {}),
    messageReader: () => messageReader(c, orgId),
  };
}

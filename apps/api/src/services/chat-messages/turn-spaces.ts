// SPDX-License-Identifier: Apache-2.0

/** What a turn's tools read and record of its conversation. */

import type { NamedSpace } from "@appstrate/core/mcp-spaces";
import type { AskedOfConversation } from "./agent-answer.ts";
import type { AgentRun } from "./owed-runs.ts";

/**
 * What a conversation's connection needs from it: the spaces a call may name (on the
 * organization endpoint, `/api/mcp/o/:org`, each space-acting tool takes a `space_id`; a
 * limited conversation's are its origin space alone), the record of the spaces the
 * conversation touched, the runs it may continue, and whether its message is still being answered.
 */
export interface TurnSpaces {
  /** Defaults apply only to the current turn and remain subject to its reachable spaces. */
  originSpaceId?: string;
  /** The turn's spaces, each with the caller's effective permissions there. */
  spaces: readonly (NamedSpace & { permissions: readonly string[] })[];
  /**
   * Record `spaceId` (one of `spaces`) on the session. Throws when it cannot be recorded, and
   * the call fails.
   */
  touch(spaceId: string): Promise<void>;
  /**
   * The space of the file `uri` names. A missing file names none, nor does one the conversation
   * holds: it is reached through its container, not a space.
   */
  fileSpace(uri: string): Promise<string | undefined>;
  /**
   * The last run the conversation launched of each agent named `agent`, saved or inline, with its
   * others that wait for an answer (`lastAgentRuns`).
   */
  lastRuns(agent: string): Promise<AgentRun[]>;
  /** What the run `runId` the conversation launched asked, while it waits (`askedOfConversation`). */
  asked(runId: string): Promise<AskedOfConversation | undefined>;
  /** Rejects once `runId`, the message's run, is over: its tools then act no more. */
  requireInFlight(runId: string): Promise<unknown>;
}

/**
 * Record the spaces a platform result says it read (a search or a configuration refusal),
 * before the result is returned. The refusal that withholds the result when a listed space is not
 * the turn's or cannot be recorded; `undefined` when every one is recorded.
 */
export async function recordResultSpaces(
  organization: TurnSpaces,
  listed: unknown,
): Promise<Record<string, unknown> | undefined> {
  if (listed === undefined) return undefined;
  const turnSpaces = new Set(organization.spaces.map((space) => space.id));
  const ids: unknown[] = Array.isArray(listed) ? listed : [null];
  const recorded =
    ids.every((id) => typeof id === "string" && turnSpaces.has(id)) &&
    (await Promise.all(ids.map((id) => organization.touch(id as string))).then(
      () => true,
      () => false,
    ));
  return recorded
    ? undefined
    : {
        code: "spaces_not_recorded",
        error: "The spaces this call read could not be recorded on the conversation.",
      };
}

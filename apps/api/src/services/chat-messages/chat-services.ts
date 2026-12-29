// SPDX-License-Identifier: Apache-2.0

/** What the chat module's routes and events ask of its messages (`PlatformServices.chatMessages`). */

import type { Context } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { withAssistant } from "@appstrate/db/conversation-spaces";
import { chatSessions, runs } from "@appstrate/db/schema";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import type { ChatConversationState } from "@appstrate/core/chat-contract";
import type { PlatformServices } from "@appstrate/core/module";
import { loadPiCodingAgentSdk } from "@appstrate/runner-pi";
import { turnUsesDrafts } from "@appstrate/shared-types/chat/turn-permissions";
import { getErrorMessage } from "@appstrate/core/errors";
import { logger } from "../../lib/logger.ts";
import type { AppEnv } from "../../types/index.ts";
import { connectAppstrateMcp } from "../run-loop/tool-sources/appstrate-client.ts";
import { namedConversationStates } from "../state/run-conversations.ts";
import { listServedEntries, NOTHING_WITHHELD } from "../state/transcript.ts";
import { authorOfRequest } from "./author.ts";
import { readChatCommands } from "./commands.ts";
import { deleteConversation } from "./delete.ts";
import { judgeModelChoice } from "./model.ts";
import { launchingSession, livingRunCounts } from "./owed-runs.ts";
import { pathOf, readMessageTree } from "./path.ts";
import { platformMcpAccess } from "./platform-connection.ts";
import { openAuthorBearer, reachOf } from "./reach.ts";
import { replyOrigin } from "./reply.ts";
import { warnIfDefaultChatConcurrency } from "./seats.ts";
import { sendMessage } from "./send.ts";
import { showVersion } from "./show-version.ts";
import { stopConversation } from "./stop.ts";
import { startWakes, wakeConversation } from "./wake.ts";

const NO_SELECTION = { skillDiscovery: true, pinnedSkills: [] };

/** The composer's `/` menu, as a conversation limited to `spaceId`, or to no space, would read it. */
async function chatCommands(c: Context<AppEnv>, spaceId: string | undefined): Promise<Response> {
  const author = await authorOfRequest(c);
  const reach = reachOf(author, {
    spaceId: spaceId ?? null,
    restricted: spaceId !== undefined,
    selection: NO_SELECTION,
  });
  const bearer = openAuthorBearer(author, reach, reach.spaces);
  try {
    return c.json(
      await readChatCommands(
        (signal) =>
          connectAppstrateMcp(platformMcpAccess(author.org.id, bearer.authorization), signal),
        {
          readsSkills: reach.callerPermissions.has("skills:read"),
          drafts: turnUsesDrafts(reach.callerPermissions),
        },
      ),
    );
  } finally {
    bearer.close();
  }
}

/** What the conversations' messages and runs say of them; one with neither is absent. */
async function conversationStates(
  orgId: string,
  sessionIds: readonly string[],
): Promise<Map<string, ChatConversationState>> {
  if (sessionIds.length === 0) return new Map();
  const [heads, living] = await Promise.all([
    db
      .select({ id: chatSessions.id, status: runs.status, choices: runs.messageChoices })
      .from(chatSessions)
      .innerJoin(runs, eq(runs.id, chatSessions.headRunId))
      .where(
        and(
          eq(chatSessions.orgId, orgId),
          inArray(chatSessions.id, [...sessionIds]),
          withAssistant,
        ),
      ),
    livingRunCounts(orgId, sessionIds),
  ]);
  const active = new Set<string>(activeRunStatusValues);
  const states = new Map(
    [...living].map(([id, activeRuns]): [string, ChatConversationState] => [
      id,
      { generating: false, activeRuns, pins: {} },
    ]),
  );
  for (const { id, status, choices } of heads) {
    states.set(id, {
      generating: active.has(status),
      activeRuns: living.get(id) ?? 0,
      pins: choices?.pins ?? {},
    });
  }
  return states;
}

export const chatMessageServices: PlatformServices["chatMessages"] = {
  start: async () => {
    // The most expensive module of the runtime graph (`packages/runner-pi/src/pi-sdk.ts`), loaded
    // now so that the first message after a boot does not wait for it.
    void loadPiCodingAgentSdk().catch((err: unknown) => {
      logger.warn("pi sdk warm-up failed: the first chat message will load it", {
        err: getErrorMessage(err),
      });
    });
    warnIfDefaultChatConcurrency();
    startWakes();
  },
  send: (c, body) => sendMessage(c as Context<AppEnv>, body),
  stop: (orgId, sessionId) => stopConversation({ orgId, sessionId }),
  remove: deleteConversation,
  commands: (c, spaceId) => chatCommands(c as Context<AppEnv>, spaceId),
  transcript: (orgId, chatSessionId, page) =>
    listServedEntries({ orgId }, { chatSessionId }, page, NOTHING_WITHHELD),
  path: async (orgId, chatSessionId) => {
    const tree = await readMessageTree(orgId, chatSessionId);
    return tree ? pathOf(tree) : { head_turn_id: null, versions: [] };
  },
  showVersion: (orgId, sessionId, choice) => showVersion({ orgId, sessionId }, choice),
  states: conversationStates,
  namedStates: namedConversationStates,
  judgeModelChoice,
  replyOrigin: (c, orgId, runId) => replyOrigin(c as Context<AppEnv>, orgId, runId),
  runStatusChanged: async ({ orgId, runId, status, messageSessionId }) => {
    // No conversation launched its own message.
    if (messageSessionId) return;
    const session = await launchingSession(orgId, runId);
    if (!session) return;
    // The list counts the runs that go (`active_runs`): one just started or ended.
    notifySessionUpdate(session.id, orgId, session.userId);
    if (status !== "started") void wakeConversation({ orgId, sessionId: session.id });
  },
};

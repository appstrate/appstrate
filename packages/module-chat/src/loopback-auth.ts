// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's instance of the loopback strategy (`@appstrate/runner-pi/loopback-token`), which
 * verifies the bearers the chat mints for its own llm-proxy and platform-MCP calls. A turn's act
 * in one of its spaces is recorded on the conversation, so the space shows among those it touched.
 */

import { touchSessionSpaces } from "@appstrate/db/conversation-spaces";
import { createLoopbackStrategy } from "@appstrate/runner-pi/loopback-token";

export const chatLoopbackStrategy = createLoopbackStrategy({
  onChatSpaceAct: (session, spaceId) => touchSessionSpaces(session, [spaceId]),
});

// SPDX-License-Identifier: Apache-2.0

/** What a chat message calls the platform with, as a test sends it. */

import type { InjectedSkills } from "@appstrate/core/chat-contract";
import { prefixedId } from "@appstrate/db/ids";
import { dispatchEnv } from "../../src/lib/internal-dispatch.ts";
import { openConversationBearer } from "../../src/lib/run-bearer.ts";
import { orgPermissions, presetPermissions } from "../../src/lib/permissions.ts";
import type { TestContext } from "./auth.ts";

/**
 * Everything an owner may grant: the ceiling of a message whose person holds it all. Read at the
 * call: another file of the process may have reset what the modules grant when this one loads.
 */
export const everyPermission = (): string[] => [
  ...new Set([...orgPermissions("owner"), ...presetPermissions("admin")]),
];

/**
 * `member`'s headers in `orgId` as one of their chat messages, capped at `permissions`; what they
 * hold is read at each request. `spaceIds` are the spaces the message was told it acts in; absent,
 * all of theirs. `chatSessionId` is the conversation it acts for and `originSpaceId` the space that
 * was opened in (absent: opened from « Tous les espaces »).
 */
export function messageHeaders(
  member: Pick<TestContext, "user">,
  orgId: string,
  options: {
    permissions: string[];
    spaceIds?: string[];
    /** Whether `spaceIds` is a limit the person chose (a limited conversation); default `true`. */
    restricted?: boolean;
    chatSessionId?: string;
    originSpaceId?: string;
    /** The role preview the message was sent under, as its `X-View-As` header. */
    viewAs?: string;
    /** The message's run and the skills its prompt shows; absent, one no row names. */
    run?: { id: string; injectedSkills: InjectedSkills };
  },
): Record<string, string> {
  const { spaceIds, restricted = true, run } = options;
  const ceiling = {
    permissions: options.permissions,
    spaceIds: spaceIds && restricted ? spaceIds : null,
    chatSessionId: options.chatSessionId ?? null,
    ...(options.viewAs !== undefined ? { viewAs: options.viewAs } : {}),
  };
  const { authorization } = openConversationBearer({
    run: {
      id: run?.id ?? prefixedId("run"),
      ceiling,
      message: {
        chatSessionId: options.chatSessionId ?? "chs_unnamed",
        injectedSkills: run?.injectedSkills ?? { skills: {} },
      },
    },
    ceiling,
    orgId,
    spaceId: options.originSpaceId ?? null,
    user: { id: member.user.id, email: member.user.email, name: member.user.name },
    ...(spaceIds && !restricted ? { conversationSpaces: spaceIds } : {}),
  });
  return { Authorization: authorization, "X-Org-Id": orgId };
}

/**
 * The `env` of `app.request` for a call a message makes in `spaceId`: a bearer reaching a set of
 * spaces acts in one of them at a time, the one its tools enter.
 */
export const enteringSpace = (spaceId: string) => dispatchEnv({ pin: { spaceId } });

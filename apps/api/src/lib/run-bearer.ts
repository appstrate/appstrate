// SPDX-License-Identifier: Apache-2.0

/**
 * The credential of the calls this process makes on the platform as a person: a run's Appstrate
 * tools, a conversation's message, or what is read for a message before it has a run. It names an
 * entry of this process's memory that lives only while its owner holds it open, so no HTTP client
 * can mint or keep one. It proves the person alone: their membership, role and permissions are read
 * at each request (`deferOrgResolution`), under the ceiling it was opened with.
 */

import { randomBytes } from "node:crypto";
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { chatActsIn, type InjectedSkills } from "@appstrate/core/chat-contract";
import type { AuthStrategy } from "@appstrate/core/module";
import { db } from "@appstrate/db/client";
import { touchLaunchingSessionSpaces } from "@appstrate/db/conversation-spaces";
import { user, type RunPlatformCeiling } from "@appstrate/db/schema";
import type { SpaceGrant } from "./permissions.ts";
import { personStanding } from "./person-standing.ts";
import type { AppEnv } from "../types/index.ts";
import type { ViewAsPersona } from "./view-as.ts";

const PREFIX = "apprun_";
const AUTH_METHOD = "run-tools";
const RUN_EXTRA = "issuingRun";

/** The run a request comes from, and the ceiling it acts under. */
export interface IssuingRun {
  id: string;
  ceiling: RunPlatformCeiling;
  /** It holds `ask_user`: the instructions of the MCP server have it ask with that tool. */
  asksQuestions?: boolean;
  /** Set for a conversation's message. */
  message?: {
    chatSessionId: string;
    /** The skills its prompt shows, as served: what `skill://` serves it without `skills:read`. */
    injectedSkills: InjectedSkills;
  };
}

interface BearerPerson {
  id: string;
  email: string;
  name: string;
}

interface BearerEntry {
  /** `null`: opened for a person, by no run. */
  run: IssuingRun | null;
  ceiling: RunPlatformCeiling;
  orgId: string;
  /** What an act naming no space defaults to: a run's own, a conversation's origin. */
  spaceId: string | null;
  user: BearerPerson;
  /** The spaces a conversation was told it acts in; a call reaches no other. */
  conversationSpaces?: readonly string[];
  /**
   * The person's reach was read as this was opened, for one request that closes it: the spaces and
   * the role preview are those, not read again at each call. The role and the rights still are.
   */
  judged?: { persona?: ViewAsPersona };
}

const open = new Map<string, BearerEntry>();

export interface RunBearer {
  authorization: string;
  close(): void;
}

/** The bearer of a conversation's message, or of what is read for one before it has a run. */
export function openConversationBearer(entry: BearerEntry): RunBearer {
  const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
  open.set(token, entry);
  return { authorization: `Bearer ${token}`, close: () => void open.delete(token) };
}

export async function openRunBearer(input: {
  run: IssuingRun;
  orgId: string;
  spaceId: string;
  userId: string;
}): Promise<RunBearer> {
  const { userId, run, orgId, spaceId } = input;
  const [person] = await db
    .select({ id: user.id, email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!person) throw new Error(`The person of run '${run.id}' no longer exists`);
  return openConversationBearer({ run, ceiling: run.ceiling, orgId, spaceId, user: person });
}

/** The spaces the person of a run may act in now under its ceiling, and what they hold in each. */
export async function ceilingReach(
  orgId: string,
  userId: string,
  { spaceIds, ...held }: RunPlatformCeiling,
): Promise<SpaceGrant[]> {
  const standing = await personStanding(orgId, userId, held);
  return (standing?.spaces ?? []).flatMap(({ space, permissions }) =>
    !spaceIds || spaceIds.includes(space.id) ? [{ spaceId: space.id, permissions }] : [],
  );
}

export const runBearerStrategy: AuthStrategy = {
  id: AUTH_METHOD,
  async authenticate({ headers }) {
    const authorization = headers.get("authorization");
    if (!authorization?.startsWith(`Bearer ${PREFIX}`)) return null;
    const entry = open.get(authorization.slice("Bearer ".length));
    if (!entry) return null;
    const { run, ceiling, orgId, spaceId } = entry;
    const { permissions, spaceIds: limit, chatSessionId } = ceiling;
    const { spaceIds, persona } = await bearerReach(entry);
    return {
      user: entry.user,
      orgId,
      authMethod: AUTH_METHOD,
      principalKind: "user",
      permissions: [],
      deferOrgResolution: true,
      ...(permissions ? { scopeCeiling: permissions } : {}),
      spaceIds,
      spaceIdsRestricted: limit !== null,
      extra: {
        ...(run ? { [RUN_EXTRA]: run } : {}),
        // Read by `adoptViewAs`, which applies it to the request.
        ...(persona ? { viewAs: persona } : {}),
        ...(spaceId && spaceIds.includes(spaceId) ? { originSpaceId: spaceId } : {}),
        beforeMcpSpaceAct: async (acted: string) => {
          if (!spaceIds.includes(acted)) throw new Error("Space outside the run's reach");
          if (chatSessionId) await touchLaunchingSessionSpaces(orgId, chatSessionId, [acted]);
        },
      },
    };
  },
};

/**
 * Where a call of the bearer may act. Always a set, as an unlimited chat turn's: without one, the
 * person's credential would reach their connections in every organization, and one call could read
 * several spaces at once. A conversation acts only where it stays its person's to run and to open.
 */
async function bearerReach({
  orgId,
  user: person,
  ceiling,
  conversationSpaces,
  judged,
}: BearerEntry): Promise<{ spaceIds: string[]; persona?: ViewAsPersona }> {
  if (judged) return { spaceIds: [...(conversationSpaces ?? [])], ...judged };
  const { spaceIds: limit } = ceiling;
  const standing = await personStanding(orgId, person.id, ceiling);
  return {
    spaceIds: (standing?.spaces ?? []).flatMap(({ space, permissions }) =>
      (!limit || limit.includes(space.id)) &&
      (!conversationSpaces ||
        (conversationSpaces.includes(space.id) && chatActsIn([...permissions])))
        ? [space.id]
        : [],
    ),
    ...(standing?.persona ? { persona: standing.persona } : {}),
  };
}

/** Whether the caller is a run or a conversation, what is read for a message before its run included. */
export function calledByLoop(c: Context<AppEnv>): boolean {
  return c.get("authMethod") === AUTH_METHOD;
}

/** The run whose Appstrate tools issued this request; no other strategy's `authExtra` names one. */
export function issuingRun(c: Context<AppEnv>): IssuingRun | null {
  if (!calledByLoop(c)) return null;
  return (c.get("authExtra")?.[RUN_EXTRA] as IssuingRun | undefined) ?? null;
}

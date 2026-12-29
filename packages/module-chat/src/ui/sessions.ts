// SPDX-License-Identifier: Apache-2.0

/**
 * Thin REST helpers over the chat session API, sent through the host's `request`
 * (scoping headers added, RFC 9457 failures thrown as the host's error). The server
 * is the single writer of messages, so there is no client message-write helper —
 * only session list/CRUD + history load.
 */

import {
  queryOptions,
  skipToken,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import type { ChatPath } from "@appstrate/core/chat-contract";
import type { TokenUsage } from "@appstrate/core/token-usage";
import type { PricingStatus } from "@appstrate/db/pricing-status";
import type { SkillSettingsPatch, PinnedSkill } from "@appstrate/shared-types/chat/skills";
import type { StoredSkills } from "./chat-skills.ts";
import type { ModelChoice, ModelChoiceChange } from "./model-choice.ts";
import { errorStatus, jsonInit, type ChatTransport } from "./runtime-context.ts";
import { chatPath } from "./chat-route.ts";

/** Fresh session id, minted client-side (`chs_` shape) — re-exported from the shared module. */
export { mintSessionId } from "@appstrate/shared-types/chat/session-id";

/** A conversation with the assistant, as the list serves it. */
export interface SessionSummary extends ModelChoice {
  object: "chat_session";
  id: string;
  title: string | null;
  /** True while a turn is generating — drives the poll cadence + unread badge. */
  generating: boolean;
  /** Runs the conversation launched itself that are not over: they outlive the turn that did. */
  active_runs: number;
  /** Server-computed: an assistant reply landed after the caller last read it. */
  unread: boolean;
  /** ISO timestamp of the last activity — surfaced as a relative time in the list. */
  updatedAt: string;
  /** The origin space: the one selected when the conversation was created, `null` from the overview. */
  spaceId: string | null;
  /** Limited to its origin space. Always false without one. */
  restricted: boolean;
  /** The spaces the conversation touched (origin first); empty when it touched none. */
  space_ids: string[];
}

/** A conversation with an agent. It is made of runs, which the host reads and draws. */
export interface NamedConversation {
  object: "named_conversation";
  id: string;
  /** Null when its person wrote no text in it and gave it no name. */
  title: string | null;
  agent: {
    /** Null once the agent is deleted. */
    packageId: string | null;
    display_name: string | null;
    icon: string | null;
    color: string | null;
  };
  /** The space of its runs. */
  spaceId: string;
  /** The last run its person sent in it, on whichever branch. */
  runId: string;
  runNumber: number | null;
  /** That run goes. */
  generating: boolean;
  /** Its person has an unread run in it, on any branch. */
  unread: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ListedConversation = SessionSummary | NamedConversation;

/** The spaces a conversation touched, its own first. */
export const spacesOfConversation = (row: ListedConversation): readonly string[] =>
  row.object === "named_conversation" ? [row.spaceId] : row.space_ids;

/** `row` when it is one with the assistant. */
export const assistantOnly = <T extends SessionSummary>(
  row: T | NamedConversation | null | undefined,
): T | null => (row?.object === "chat_session" ? row : null);

/**
 * Prefix every chat-session-list key starts with (module-local, not the typed
 * client). Exported for the app shell, which invalidates on it — a prefix match,
 * so it still reaches the keys below.
 */
export const SESSIONS_QUERY_KEY = ["chat", "sessions"] as const;

/** Every conversation list of organization `orgId`, whatever its filter. */
export function orgSessionsQueryKey(orgId: string | undefined): readonly unknown[] {
  return [...SESSIONS_QUERY_KEY, orgId];
}

/**
 * The conversation list of ONE organization under ONE space filter (`null`: every conversation).
 * Both belong in the key, or the cache would serve another organization's or filter's list.
 */
export function sessionsQueryKey(
  orgId: string | undefined,
  spaceId: string | null,
): readonly unknown[] {
  return [...orgSessionsQueryKey(orgId), spaceId];
}

/**
 * The title-search results under one filter. Nested under `sessionsQueryKey` on
 * purpose: an invalidation (or `setQueriesData`) on the prefix reaches the
 * filtered lists too. The default list's key shape is unchanged — the
 * local-first patch in `index.tsx` addresses it exactly.
 */
export function sessionsSearchQueryKey(
  orgId: string | undefined,
  spaceId: string | null,
  q: string,
): readonly unknown[] {
  return [...sessionsQueryKey(orgId, spaceId), "search", q];
}

/**
 * One conversation, read by id whatever the list's filter, under the shell's typed-client key for
 * `GET /api/orgs/{orgId}/chat/sessions/{id}`: one cache for the module and the host, which
 * refetches it on the conversation's session signal.
 */
export function sessionQueryKey(orgId: string | undefined, id: string | null): readonly unknown[] {
  return ["get", "/api/orgs/{orgId}/chat/sessions/{id}", { params: { path: { orgId, id } } }];
}

export interface SessionsPage {
  data: ListedConversation[];
  hasMore: boolean;
}

export type SessionsCache = InfiniteData<SessionsPage, string | undefined>;

export async function fetchSessionsPage(
  transport: ChatTransport,
  startingAfter: string | undefined,
  q?: string,
): Promise<SessionsPage> {
  const params = new URLSearchParams();
  if (transport.spaceId) params.set("spaceId", transport.spaceId);
  if (q) params.set("q", q);
  if (startingAfter) params.set("startingAfter", startingAfter);
  const query = params.size > 0 ? `?${params}` : "";
  const res = await transport.request(chatPath(transport, `/sessions${query}`));
  const body = (await res.json()) as Partial<SessionsPage>;
  return { data: body.data ?? [], hasMore: body.hasMore ?? false };
}

/** Patch every loaded page (`first` = head page); an absent cache stays absent unless seeded. */
export function patchSessionsCache(
  prev: SessionsCache | undefined,
  fn: (rows: ListedConversation[], first: boolean) => ListedConversation[],
  seed?: ListedConversation,
): SessionsCache | undefined {
  if (!prev)
    return seed ? { pages: [{ data: [seed], hasMore: false }], pageParams: [undefined] } : prev;
  return { ...prev, pages: prev.pages.map((p, i) => ({ ...p, data: fn(p.data, i === 0) })) };
}

/**
 * Writes what changed in conversation `id`, one with the assistant, on its own reading and on its row
 * in every cached list.
 */
export function patchSession(
  queryClient: QueryClient,
  orgId: string | undefined,
  id: string,
  update: <T extends SessionSummary>(row: T) => T,
): void {
  queryClient.setQueryData<ReadConversation | null>(sessionQueryKey(orgId, id), (row) =>
    row?.object === "chat_session" ? update<SessionHistory>(row) : row,
  );
  queryClient.setQueriesData<SessionsCache>({ queryKey: orgSessionsQueryKey(orgId) }, (prev) =>
    patchSessionsCache(prev, (rows) =>
      rows.map((row) => (row.id === id && row.object === "chat_session" ? update(row) : row)),
    ),
  );
}

/**
 * One filtered list as a turn of conversation `id` starts: its row marked generating and moved to
 * the head. A conversation created by this turn (`created`: its origin and limit) is not listed
 * yet, so its row is made, with its origin as the only space it touched. An existing one missing
 * from the list stays out: the filter excludes it, and only the server knows which spaces it touched.
 */
export function startTurnRow(
  prev: SessionsCache | undefined,
  turn: {
    id: string;
    created: { originSpaceId: string | null; restricted: boolean; model: ModelChoice } | null;
    now: string;
  },
): SessionsCache | undefined {
  const { id, created, now } = turn;
  const listed = assistantOnly(prev?.pages.flatMap((p) => p.data).find((s) => s.id === id));
  const base =
    listed ??
    (created && {
      object: "chat_session" as const,
      id,
      title: null,
      unread: false,
      active_runs: 0,
      spaceId: created.originSpaceId,
      restricted: created.restricted,
      ...created.model,
      space_ids: created.originSpaceId ? [created.originSpaceId] : [],
    });
  if (!base) return prev;
  const row: SessionSummary = { ...base, generating: true, updatedAt: now };
  return patchSessionsCache(
    prev,
    (rows, first) => [...(first ? [row] : []), ...rows.filter((s) => s.id !== id)],
    row,
  );
}

/**
 * Reflect a deleted conversation in every cached list of its organization, whatever its space
 * filter or title search. Cancels the in-flight reads first so a stale (pre-delete) response
 * cannot resurrect the row; the periodic poll reconciles later drift.
 */
export async function dropSessionFromLists(
  queryClient: QueryClient,
  orgId: string | undefined,
  id: string,
): Promise<void> {
  const queryKey = orgSessionsQueryKey(orgId);
  await queryClient.cancelQueries({ queryKey });
  queryClient.setQueriesData<SessionsCache>({ queryKey }, (prev) =>
    patchSessionsCache(prev, (rows) => rows.filter((s) => s.id !== id)),
  );
}

/** Flatten the loaded pages; a row seen twice (bumped mid-walk) keeps its first occurrence. */
export function flattenSessions(cache: SessionsCache): ListedConversation[] {
  const seen = new Set<string>();
  return cache.pages.flatMap((p) => p.data.filter((s) => !seen.has(s.id) && seen.add(s.id)));
}

export async function renameSession(
  transport: ChatTransport,
  id: string,
  title: string,
): Promise<void> {
  await transport.request(chatPath(transport, `/sessions/${id}`), jsonInit("PATCH", { title }));
}

/**
 * Limit (`restricted: true`) or lift (`false`) the conversation's confinement to its origin space;
 * `spaceId` gives a conversation without an origin the one it is limited to.
 */
export async function setSessionLimit(
  transport: ChatTransport,
  id: string,
  limit: { restricted: boolean; spaceId?: string },
): Promise<void> {
  await transport.request(chatPath(transport, `/sessions/${id}`), jsonInit("PATCH", limit));
}

/** The model the next messages of the conversation go to; one already running keeps its own. */
export async function setSessionModel(
  transport: ChatTransport,
  id: string,
  change: ModelChoiceChange,
): Promise<void> {
  await transport.request(chatPath(transport, `/sessions/${id}`), jsonInit("PATCH", change));
}

export async function deleteSession(transport: ChatTransport, id: string): Promise<void> {
  await transport.request(chatPath(transport, `/sessions/${id}`), { method: "DELETE" });
}

/** Mark the session read server-side (clears `unread`). Idempotent. */
export async function markSessionRead(transport: ChatTransport, id: string): Promise<void> {
  await transport.request(chatPath(transport, `/sessions/${id}/read`), { method: "PUT" });
}

/** Explicitly stop the server-side producer for an active conversation. */
export async function stopSession(transport: ChatTransport, id: string): Promise<void> {
  await transport.request(chatPath(transport, `/sessions/${id}/stop`), { method: "POST" });
}

/** Shows another version of a message, with what followed it. `headTurnId`: the last message on screen. */
export async function showVersion(
  transport: ChatTransport,
  id: string,
  { turnId, headTurnId }: { turnId: string; headTurnId: string | null },
): Promise<ChatPath> {
  const res = await transport.request(
    chatPath(transport, `/sessions/${id}/head`),
    jsonInit("PUT", { turn_id: turnId, head_turn_id: headTurnId }),
  );
  return (await res.json()) as ChatPath;
}

/** The session's skills as a session DTO carries them. */
function storedSkillsOf(dto: { skill_discovery: boolean; pins: PinnedSkill[] }): StoredSkills {
  return { skillDiscovery: dto.skill_discovery, pins: dto.pins };
}

/** Apply the changed settings and read the confirmed selection. */
export async function updateSessionSkills(
  transport: ChatTransport,
  id: string,
  change: SkillSettingsPatch,
): Promise<StoredSkills> {
  const res = await transport.request(
    chatPath(transport, `/sessions/${id}/skills`),
    jsonInit("PATCH", change),
  );
  return storedSkillsOf((await res.json()) as { skill_discovery: boolean; pins: PinnedSkill[] });
}

/** What the detail route adds to a conversation's row as is. */
interface SessionDetail extends SessionSummary, ChatPath {
  createdAt: string;
  /** Tokens of every model call metered for the conversation's turns, not for the runs it launched. */
  usage: TokenUsage;
  /** What those calls cost in USD; null while none was metered. */
  cost: number | null;
  cost_pricing_status: PricingStatus | null;
}

/** A conversation as the detail route serves it: its row, skill selection and spend. */
export interface SessionHistory extends SessionDetail {
  skills: StoredSkills;
}

export type ReadConversation = SessionHistory | NamedConversation;

/** `null` when the caller has no such conversation (the route's 404). */
export async function loadHistory(
  transport: ChatTransport,
  id: string,
): Promise<ReadConversation | null> {
  let res: Response;
  try {
    res = await transport.request(chatPath(transport, `/sessions/${id}`));
  } catch (error) {
    if (errorStatus(error) === 404) return null;
    throw error;
  }
  const read = (await res.json()) as
    NamedConversation | (SessionDetail & { skill_discovery: boolean; pins: PinnedSkill[] });
  if (read.object === "named_conversation") return read;
  const { skill_discovery, pins, ...row } = read;
  return { ...row, skills: storedSkillsOf({ skill_discovery, pins }) };
}

/**
 * The conversation `id` (`null`: none, nothing read). Fresh by push: the host's realtime refetches
 * it on the conversation's session signal, never on a timer. Waits for the transport.
 */
export function sessionQuery(transport: ChatTransport | null | undefined, id: string | null) {
  return queryOptions({
    queryKey: sessionQueryKey(transport?.orgId, id),
    queryFn: transport && id ? () => loadHistory(transport, id) : skipToken,
    staleTime: Infinity,
    // Read again on every mount: nothing else refreshes a conversation no one was watching.
    gcTime: 0,
  });
}

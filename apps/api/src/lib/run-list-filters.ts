// SPDX-License-Identifier: Apache-2.0

import type { Context } from "hono";
import { z } from "zod";
import { eq, ilike, inArray, not, or, type SQL } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { likeContains } from "@appstrate/db/like-pattern";
import { runStatusValues, type RunStatus } from "@appstrate/core/run-status";
import { parseListLimit, parseStrictQuery } from "@appstrate/core/list-query";
import type { AppEnv } from "../types/index.ts";
import { invalidRequest } from "./errors.ts";
import type { EnrichedRun } from "@appstrate/shared-types";
import {
  closedSet,
  instant,
  packageIdFilter,
  parseClosedSetFilter,
  parseFieldSelection,
  parseIdFilter,
  parseSpaceIdFilter,
} from "./list-query.ts";
import {
  inConversation,
  nameHolds,
  runsOfConversation,
  type NameReader,
} from "./run-conversation.ts";

/** `runs.run_number` is an int4: a larger number names no run, and binding it overflows. */
const MAX_RUN_NUMBER = 2_147_483_647;

/**
 * Keys of a run row that `?fields=` may select: every key of the list row,
 * `Record` making a field added to `EnrichedRun` without being listed here a
 * type error. `inline_manifest`, `inline_prompt`, `final_message`, `can_reply`,
 * `can_message` and `question` only exist on the detail read.
 */
const RUN_LIST_FIELD_FLAGS = {
  id: true,
  packageId: true,
  userId: true,
  endUserId: true,
  apiKeyId: true,
  orgId: true,
  spaceId: true,
  scheduleId: true,
  status: true,
  input: true,
  client_tools: true,
  result: true,
  artifacts: true,
  checkpoint: true,
  error: true,
  model_error: true,
  metadata: true,
  started_at: true,
  completed_at: true,
  duration: true,
  cost: true,
  cost_pricing_status: true,
  runNumber: true,
  token_usage: true,
  version_label: true,
  version_ref: true,
  model_label: true,
  model_source: true,
  generation: true,
  generation_override: true,
  runner_name: true,
  runner_kind: true,
  agent_scope: true,
  agent_name: true,
  runOrigin: true,
  contextSnapshot: true,
  modelCredentialId: true,
  connection_overrides: true,
  dependency_overrides: true,
  origin_run_id: true,
  origin_chat_session_id: true,
  origin_tool_call_id: true,
  root_run_id: true,
  previous_response_id: true,
  conversation_id: true,
  message_session_id: true,
  message_field: true,
  of_assistant: true,
  tool_call_count: true,
  user_name: true,
  end_user_name: true,
  api_key_name: true,
  schedule_name: true,
  model_connection_label: true,
  run_size: true,
  sandbox_egress: true,
  connections_used: true,
  integrations_unbound: true,
  unread: true,
  file_counts: true,
  origin_run: true,
  previous_run: true,
  answered: true,
  answered_by_run_id: true,
  sub_runs: true,
  conversation: true,
  package_ephemeral: true,
} satisfies Record<
  Exclude<
    keyof EnrichedRun,
    "inline_manifest" | "inline_prompt" | "final_message" | "can_reply" | "can_message" | "question"
  >,
  true
>;

export const RUN_LIST_FIELDS = Object.keys(RUN_LIST_FIELD_FLAGS);

/** The `?fields=` projection of every run list; `null` = the full row. */
function parseRunListFields(c: Context<AppEnv>): Set<string> | null {
  return parseFieldSelection(c, RUN_LIST_FIELDS);
}

/** The filters every run list accepts. */
export interface RunListFilters {
  /**
   * Any of these statuses — "everything that broke" is `["failed", "timeout"]`.
   * `RunStatus`, not `string`: the route refuses an unknown value with a 400,
   * and the narrow type keeps a caller from turning a typo into no filter.
   */
  status?: RunStatus[];
  /**
   * Free text: the agent a run executed (its scope and name, as stamped on the
   * run), the error it ended on, the name of its conversation (`nameHolds`);
   * digits also match the run number (`runSearchCondition`). A substring match,
   * unindexed.
   */
  search?: string;
  /** Only the messages of conversations, or only the other runs (`inConversation`). */
  inConversation?: boolean;
  /** Only the runs of this conversation, named by the run that opened it. */
  conversationId?: string;
  /** Only the runs that wait for the actor's answer (`awaitsAnswerOf`, which each list asks). */
  awaitingAnswer?: boolean;
}

export const runListFilterParams = {
  // Checked by `parseRunListFilters`.
  status: z.string().optional(),
  q: z.string().optional(),
  in_conversation: closedSet(["true", "false"]),
  conversation_id: z.string().optional(),
  awaiting_answer: closedSet(["me"]),
};

/** `?fold=conversation`: one row per conversation, the latest run the filters keep of it. */
const RUN_FOLDS = ["conversation"] as const;
export type RunFold = (typeof RUN_FOLDS)[number];

/** How every run list is cut: its page, its projection, and what one row stands for. */
export const runListPageParams = {
  // Checked by `parseListLimit` (anything but 1..100 is a 400).
  limit: z.string().optional(),
  startingAfter: z.string().optional(),
  fields: z.string().optional(),
  fold: closedSet(RUN_FOLDS),
};

/** What {@link runListPageParams} ask, as the state layer takes it. */
export interface RunListPageOptions {
  limit: number;
  startingAfter?: string;
  fold?: RunFold;
  /** `null`: whole rows. */
  fields: ReadonlySet<string> | null;
}

export function parseRunListPage(
  c: Context<AppEnv>,
  query: z.infer<z.ZodObject<typeof runListPageParams>>,
): RunListPageOptions {
  return {
    limit: parseListLimit(c, { defaultLimit: 20 }),
    startingAfter: query.startingAfter || undefined,
    fields: parseRunListFields(c),
    fold: query.fold,
  };
}

/** `status` on the terms of {@link parseClosedSetFilter}. */
export function parseRunListFilters(
  query: z.infer<z.ZodObject<typeof runListFilterParams>>,
): RunListFilters {
  // Bounded because it reaches an unindexed substring match.
  if (query.q && query.q.length > 200) {
    throw invalidRequest("q must be 200 characters or fewer", "q");
  }
  return {
    status: parseClosedSetFilter(query.status, runStatusValues, "status"),
    search: query.q?.trim() || undefined,
    inConversation: query.in_conversation && query.in_conversation === "true",
    conversationId: query.conversation_id || undefined,
    awaitingAnswer: query.awaiting_answer === "me" || undefined,
  };
}

/**
 * Literal user text against the agent a run executed and the error it ended on;
 * a query of digits, optionally `#`-prefixed, also matches the run number.
 */
export function runSearchCondition(search: string): SQL {
  const pattern = likeContains(search);
  const matches: SQL[] = [
    ilike(runs.agentName, pattern),
    ilike(runs.agentScope, pattern),
    ilike(runs.error, pattern),
  ];
  const digits = /^#?(\d+)$/.exec(search)?.[1];
  const runNumber = digits ? Number(digits) : 0;
  if (runNumber > 0 && runNumber <= MAX_RUN_NUMBER) matches.push(eq(runs.runNumber, runNumber));
  return or(...matches)!;
}

/** The conditions of `parseRunListFilters`' result; an absent filter adds none. */
export function runListConditions(
  filters: RunListFilters,
  readable: SQL,
  reader: NameReader,
): SQL[] {
  const conditions: SQL[] = [];
  // An empty list would be `IN ()`, SQL for "nothing", where the caller meant no filter.
  if (filters.status?.length) conditions.push(inArray(runs.status, filters.status));
  if (filters.search) {
    const named = nameHolds(filters.search, readable, reader);
    conditions.push(or(runSearchCondition(filters.search), named)!);
  }
  if (filters.inConversation !== undefined) {
    const message = inConversation(readable);
    conditions.push(filters.inConversation ? message : not(message));
  }
  if (filters.conversationId) conditions.push(runsOfConversation(filters.conversationId));
  return conditions;
}

/**
 * The closed set `?kind=` accepts, as a value — the route validates the query
 * parameter against it, so the tuple and the type cannot drift.
 */
const GLOBAL_RUN_KINDS = ["all", "package", "inline"] as const;
type GlobalRunKind = (typeof GLOBAL_RUN_KINDS)[number];

/** `?space_kind=`: narrows the caller's reach to team spaces or to personal ones. */
const SPACE_KINDS = ["team", "personal"] as const;
type SpaceKind = (typeof SPACE_KINDS)[number];

/** `?level=`: the runs where a tree starts for the caller, or those below one it reads. */
const RUN_LEVELS = ["root", "sub"] as const;
type RunLevel = (typeof RUN_LEVELS)[number];

/** Which runs `GET /api/runs`, `GET /api/orgs/{orgId}/runs` and its `/summary` keep. */
export interface GlobalRunFilters extends RunListFilters {
  /** Only these runs; an id the caller does not read matches nothing. */
  ids?: string[];
  kind?: GlobalRunKind;
  startDate?: Date;
  endDate?: Date;
  /** Only the runs this conversation launched. */
  chatSessionId?: string;
  /** Only the runs of this conversation, at every depth (`conversationRunIds`). */
  contextChatSessionId?: string;
  /** Only the runs this run launched with a tool call (`origin_run_id`). */
  originRunId?: string;
  /** Only the runs of one level of the run trees; absent = every run. */
  level?: RunLevel;
  /** Only the sub-runs of this root, at every depth; a middle run is the root of none. */
  rootRunId?: string;
  /** Only the runs that continue this one (`runs.previous_run_id`). */
  previousRunId?: string;
  /** Only the runs of this package; one the grants do not reach yields no row. */
  packageId?: string;
  /** Only the runs the actor has not read (`unreadRunCondition`). */
  unread?: boolean;
  /** `?user=me`: the actor's own runs in every space, even where they read all. */
  ownOnly?: boolean;
  /** Only the runs of team spaces or of personal ones (a space with an owner); narrows the reach, never widens it. */
  spaceKind?: SpaceKind;
  /** Only the runs of these spaces; an id the caller does not reach matches nothing. */
  spaceIds?: string[];
}

/**
 * `?include_messages=`, on every run list a message can be in: those of the caller's own chat
 * conversations, left out otherwise. Who has any to list: `messageReader` (`lib/named-run.ts`).
 */
export const includeMessagesFilter = closedSet(["true", "false"]);

const runFilterQuerySchema = z
  .object({
    ...runListFilterParams,
    // Checked by `parseIdFilter`.
    id: z.string().optional(),
    user: closedSet(["me"]),
    kind: closedSet(GLOBAL_RUN_KINDS),
    unread: closedSet(["true", "false"]),
    include_messages: includeMessagesFilter,
    start_date: instant.optional(),
    end_date: instant.optional(),
    chat_session_id: z.string().optional(),
    context_chat_session_id: z.string().optional(),
    origin_run_id: z.string().optional(),
    level: closedSet(RUN_LEVELS),
    root_run_id: z.string().optional(),
    previous_response_id: z.string().optional(),
    space_kind: closedSet(SPACE_KINDS),
    // Checked by `parseSpaceIdFilter`.
    spaceId: z.string().optional(),
    packageId: packageIdFilter,
  })
  .strict();

const runListQuerySchema = runFilterQuerySchema.extend(runListPageParams);

/** The filters a request asks for: whose messages `includeMessages` brings in is its caller's to say. */
type RequestedRunFilters = GlobalRunFilters & { includeMessages: boolean };

function globalRunFilters(query: z.infer<typeof runFilterQuerySchema>): RequestedRunFilters {
  return {
    ...parseRunListFilters(query),
    ids: parseIdFilter(query.id, "id"),
    // `user=me` narrows to the caller's own runs even where `runs:read-all`
    // would have widened the list. An end-user needs no branch of its own:
    // `read-all` is not grantable to them.
    ownOnly: query.user === "me",
    kind: query.kind,
    unread: query.unread === "true",
    includeMessages: query.include_messages === "true",
    startDate: query.start_date ? new Date(query.start_date) : undefined,
    endDate: query.end_date ? new Date(query.end_date) : undefined,
    chatSessionId: query.chat_session_id || undefined,
    contextChatSessionId: query.context_chat_session_id || undefined,
    originRunId: query.origin_run_id || undefined,
    level: query.level,
    rootRunId: query.root_run_id || undefined,
    previousRunId: query.previous_response_id || undefined,
    packageId: query.packageId,
    spaceKind: query.space_kind,
    spaceIds: parseSpaceIdFilter(query.spaceId),
  };
}

/** The query of `GET /api/orgs/{orgId}/runs/summary`: the filters of the lists, no page. Strict. */
export function parseGlobalRunFilterQuery(c: Context<AppEnv>): RequestedRunFilters {
  return globalRunFilters(parseStrictQuery(c, runFilterQuerySchema));
}

/**
 * The query of `GET /api/runs` and `GET /api/orgs/{orgId}/runs`. Strict: an
 * unknown parameter is a 400, as is a value outside a closed set. Keyset-paged:
 * `startingAfter` is the last run id of the previous page; `limit` is 20 when
 * absent.
 */
export function parseGlobalRunListQuery(
  c: Context<AppEnv>,
): RequestedRunFilters & RunListPageOptions {
  const query = parseStrictQuery(c, runListQuerySchema);
  return { ...globalRunFilters(query), ...parseRunListPage(c, query) };
}

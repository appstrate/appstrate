// SPDX-License-Identifier: Apache-2.0

/**
 * The run the run surfaces' tests share. One fixture rather than a copy per
 * suite: several suites render the same run through different surfaces (the
 * table row, the card, the duration leaf), and a fixture that drifts between
 * them makes "the table shows it, the card does not" impossible to trust.
 */

import type { QueryKey } from "@tanstack/react-query";
import type {
  ConversationSummary,
  EnrichedRun,
  RelatedRun,
  SubRunsSummary,
} from "@appstrate/shared-types";
import type { RunView } from "../components/run-detail/use-run-view.ts";

export const STARTED_AT = "2026-07-01T10:00:00.000Z";

/** A terminal run carrying every field a run surface can display. */
export function makeRun(overrides: Partial<EnrichedRun> = {}): EnrichedRun {
  return {
    id: "run_1",
    runNumber: 42,
    status: "success",
    packageId: "@acme/reporter",
    started_at: STARTED_AT,
    duration: 4200,
    error: null,
    client_tools: null,
    file_counts: { input: 2, output: 1 },
    user_name: "Alice",
    package_ephemeral: false,
    token_usage: {
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 4,
    },
    previous_response_id: null,
    previous_run: null,
    conversation_id: null,
    origin_run_id: null,
    origin_run: null,
    origin_chat_session_id: null,
    sub_runs: null,
    conversation: null,
    message_field: null,
    message_session_id: null,
    of_assistant: false,
    question: null,
    answered: false,
    answered_by_run_id: null,
    ...overrides,
  } as unknown as EnrichedRun;
}

/** All that the tabs of `run` draw, its transcript read and empty unless told. */
export const makeRunView = (run: EnrichedRun, overrides: Partial<RunView> = {}) =>
  ({
    run,
    ancestors: [],
    below: null,
    transcriptLoading: false,
    running: false,
    launched: { subRuns: 0, mcpRuns: [] },
    output: null,
    outputCall: undefined,
    turnRows: [],
    counts: { messages: 0, tools: 0, steps: 0, warnings: 0, errors: 0 },
    handedOver: false,
    externalResults: [],
    modelFallback: null,
    errorReason: null,
    memoryLoading: false,
    memoryCount: 0,
    ...overrides,
  }) as RunView;

/** What a run says of the one it continues, `run_0` unless told. */
export function continuing(previous: Partial<RelatedRun> = {}) {
  const previous_run: RelatedRun = {
    id: "run_0",
    runNumber: 41,
    status: "success",
    spaceId: "spc_a",
    packageId: "@acme/reporter",
    agent_name: null,
    package_ephemeral: false,
    ...previous,
  };
  return {
    previous_response_id: previous_run.id,
    conversation_id: previous_run.id,
    previous_run,
  };
}

/** What a row says of the runs below it: one that is over, nothing else recorded. */
export function makeSubRuns(overrides: Partial<SubRunsSummary> = {}): SubRunsSummary {
  return {
    total: 1,
    active: 0,
    failed: 0,
    cost: null,
    cost_pricing_status: null,
    tool_call_count: null,
    ...overrides,
  };
}

/** What a row says of the conversation it stands for: two read messages that are over, nothing else recorded. */
export function makeConversation(
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id: null,
    title: null,
    total: 2,
    active: 0,
    failed: 0,
    unread: false,
    cost: null,
    cost_pricing_status: null,
    ...overrides,
  };
}

/** What a conversation's agents of every level come to: none unless told. */
export const makeRunsSummary = (overrides: Partial<SubRunsSummary> = {}) => ({
  object: "runs_summary",
  ...makeSubRuns({ total: 0, tool_call_count: 0, ...overrides }),
});

/** Where that is read, for the conversation `chs_1` of the test organization. */
export const runsSummaryKey = (level?: "root" | "sub"): QueryKey => [
  "get",
  "/api/orgs/{orgId}/runs/summary",
  { params: { path: { orgId: "org_1" }, query: { context_chat_session_id: "chs_1", level } } },
];
export const RUNS_SUMMARY_KEY = runsSummaryKey();

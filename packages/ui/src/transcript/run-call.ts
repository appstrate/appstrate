// SPDX-License-Identifier: Apache-2.0

/**
 * A tool call that launched a run, read off the call, the platform's record of the launch and the
 * call's response: pure. A call launching a run by its name and arguments (`start_run`,
 * `continue_run`, `invoke_operation` of `runAgent` / `runInline` / `answerRun`) is a run from its
 * first chunk; any call the platform recorded launching one (`ToolCallItem.launched`, a
 * `run_launched` step) is one too. A call that only reads a run is an ordinary call. The renderer
 * draws such a call as that run (`nested-run.tsx`).
 */

import {
  terminalRunStatusValues,
  type RunStatus,
  type TerminalRunStatus,
} from "@appstrate/core/run-status";
import { formatDuration } from "@appstrate/core/format";
import { platformOwnName } from "@appstrate/core/integration";
import { INLINE_SHADOW_SCOPE } from "@appstrate/core/naming";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { unwrapMcpResult } from "@appstrate/core/mcp-result";
import type { NestedRunHost, RunFacts } from "./nested-run-host.ts";
import type { ToolCallItem } from "./transcript-rows.ts";
import type { TranscriptText, TranscriptTranslate } from "./transcript-text.ts";

const RUN_LAUNCH_TOOLS: ReadonlySet<string> = new Set(["start_run", "continue_run"]);
const RUN_LAUNCH_OPERATIONS: ReadonlySet<string> = new Set(["runAgent", "runInline", "answerRun"]);
const TERMINAL: ReadonlySet<string> = new Set(terminalRunStatusValues);

/**
 * The call launches a run, known from its name and arguments before any response. Only the
 * platform's own tools, by either of their names (`platformOwnName`): a third party's
 * `x__start_run` is none of ours (the platform's record of a launch, `ToolCallItem.launched`,
 * covers a launch reached any other way).
 */
export function isRunLaunchCall(name: string, args: unknown): boolean {
  const tool = platformOwnName(name);
  if (RUN_LAUNCH_TOOLS.has(tool)) return true;
  if (tool !== "invoke_operation") return false;
  const operation = asRecordOrNull(args)?.operation_id;
  return typeof operation === "string" && RUN_LAUNCH_OPERATIONS.has(operation);
}

/**
 * The run resource a response carries: the invoke envelope's `body`, else the response itself
 * (`start_run`, `continue_run`). Only a `run_`-prefixed id names a run.
 */
function runResource(response: unknown): Record<string, unknown> | null {
  const unwrapped = asRecordOrNull(unwrapMcpResult(response));
  if (!unwrapped) return null;
  const body = asRecordOrNull(unwrapped.body);
  if (typeof body?.id === "string" && body.id.startsWith("run_")) return body;
  return typeof unwrapped.id === "string" && unwrapped.id.startsWith("run_") ? unwrapped : null;
}

/** The run `response` names. */
export function namedRunId(response: unknown): string | undefined {
  const id = runResource(response)?.id;
  return typeof id === "string" ? id : undefined;
}

export function isTerminalRunStatus(
  status: string | null | undefined,
): status is TerminalRunStatus {
  return typeof status === "string" && TERMINAL.has(status);
}

/** The run ended without doing its work: a cancellation is a choice, not a failure. */
export function isFailedRunStatus(status: string | undefined): boolean {
  return status === "failed" || status === "timeout";
}

/** The run ended well, so the external calls it left unanswered are the caller's to answer. */
export function handsOverCalls({ status }: { status?: string | undefined }): boolean {
  return status === "success" || status === "input_required";
}

export interface RunCall {
  /** `null` while the run is being launched (not created yet). */
  runId: string | null;
  /** The status the response states (a launch's `pending`, a wait's terminal one). */
  status?: string;
  /** The space the run ran in, as the response says it. */
  spaceId?: string;
  /** The agent's package, when the response names it. */
  packageId?: string;
  /** How many files it published, when the response lists them. */
  files?: number;
  /** The launch failed before any run existed. */
  launchFailed: boolean;
}

/**
 * The run `item` launched, or `null` for a call that launched none. The response, once there, is
 * what the call says of its run; before it, the platform's record of the launch names the run. An
 * end the transcript told later (`ToolCallItem.runEnded`) outlives a launch's stored `pending`. An
 * external tool launches none, whatever its name.
 */
export function runCallOf(item: ToolCallItem): RunCall | null {
  if (item.client) return null;
  const launch = isRunLaunchCall(item.name, item.arguments);
  const { response, launched, runEnded } = item;
  if (!launch && !launched) return null;
  // An error response may carry the run, failed. A response naming another run is not this one's.
  const named = response ? runResource(response.response) : null;
  const resource = launched && named?.id !== launched.runId ? null : named;
  const runId = launched?.runId ?? (typeof resource?.id === "string" ? resource.id : null);
  if (!runId) {
    if (!response) return { runId: null, launchFailed: false };
    return item.state !== "success" ? { runId: null, launchFailed: true } : null;
  }
  if (!response) {
    // Only the launch's record names the run yet.
    return {
      runId,
      ...(runEnded ? { status: runEnded } : {}),
      spaceId: launched?.spaceId,
      packageId: launched?.packageId,
      launchFailed: false,
    };
  }
  const status = runEnded ?? (typeof resource?.status === "string" ? resource.status : undefined);
  const spaceId =
    response.acted_space_ids?.[response.acted_space_ids.length - 1] ??
    (typeof resource?.spaceId === "string" ? resource.spaceId : launched?.spaceId);
  const packageId =
    typeof resource?.packageId === "string" ? resource.packageId : launched?.packageId;
  return {
    runId,
    ...(status ? { status } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(packageId ? { packageId } : {}),
    ...(Array.isArray(resource?.files) ? { files: resource.files.length } : {}),
    launchFailed: false,
  };
}

/** The call is drawn as a run: never a step of an activity. */
export function isRunCall(item: ToolCallItem): boolean {
  return runCallOf(item) !== null;
}

/** Where a run is at. A row read before the end is behind a response that tells it. */
export function runCallStatus(
  item: ToolCallItem,
  call: RunCall,
  facts: RunFacts | undefined,
): string | undefined {
  if (facts && (isTerminalRunStatus(facts.status) || !isTerminalRunStatus(call.status))) {
    return facts.status;
  }
  return call.status ?? (item.state === "running" ? "running" : undefined);
}

/** The words for a launch over without a run known: refused, or cut before its answer. */
export function launchEndKey(
  item: ToolCallItem,
  call: RunCall,
): "run.launchFailed" | "run.launchInterrupted" | null {
  if (call.launchFailed) return "run.launchFailed";
  return call.runId === null && item.state === "interrupted" ? "run.launchInterrupted" : null;
}

/**
 * `finished` is `null` while nothing says where one is at: a call's stored `pending` does not.
 * `waiting`: those that asked, until they are answered.
 */
export function runsProgress(
  items: readonly ToolCallItem[],
  runs: NestedRunHost["runs"],
): { finished: number | null; waiting: number; failed: number } {
  let finished = 0;
  let waiting = 0;
  let failed = 0;
  let known = true;
  for (const item of items) {
    const call = runCallOf(item);
    if (!call) continue;
    const facts = call.runId ? runs?.get(call.runId) : undefined;
    const status = runCallStatus(item, call, facts);
    if (status === "input_required" && !facts?.answered) waiting += 1;
    else if (launchEndKey(item, call) || isTerminalRunStatus(status)) finished += 1;
    else if (!facts && item.state !== "running") known = false;
    if (call.launchFailed || isFailedRunStatus(status)) failed += 1;
  }
  return { finished: known ? finished : null, waiting, failed };
}

export function runStatusLabel(
  t: TranscriptTranslate,
  status: RunStatus,
  facts?: Pick<RunFacts, "answered">,
): string {
  if (status === "input_required" && facts?.answered) return t("common:status.answered");
  return t(status === "success" ? "transcript.run.ended" : `common:status.${status}`);
}

/**
 * What a run's header says of it, figure by figure; one that is zero or unknown is left out.
 * `ended`: its own transcript ended, whatever the outcome the call states. `waiting`: the host
 * reports it `pending`, which a call's stored `pending` does not prove. `heldTools`: the calls its
 * open transcript holds, the only count of a run in flight.
 */
export function runSummary(
  { t, locale, runsAs }: TranscriptText,
  {
    status,
    launching,
    running,
    waiting = false,
    ended,
    facts,
    heldTools = 0,
  }: {
    status?: string | undefined;
    launching: boolean;
    running: boolean;
    waiting?: boolean;
    ended: boolean;
    facts?: RunFacts | undefined;
    heldTools?: number | undefined;
  },
): string[] {
  // Neither a terminal status nor a run known to go: what is known is left unsaid.
  const head = launching
    ? t("run.starting")
    : isTerminalRunStatus(status)
      ? runStatusLabel(t, status, facts)
      : running
        ? runStatusLabel(t, waiting ? "pending" : "running")
        : ended
          ? t("transcript.run.ended")
          : null;
  const over = isTerminalRunStatus(status) || ended;
  const tools = (over && facts?.toolCalls) || heldTools;
  const subRuns = facts?.subRuns?.total ?? 0;
  return [
    head,
    over && facts?.duration ? formatDuration(facts.duration, locale) : null,
    tools > 0 ? t("transcript.run.tools", { count: tools }) : null,
    subRuns > 0
      ? t(runsAs === "runs" ? "transcript.run.subRuns" : "transcript.run.subAgents", {
          count: subRuns,
        })
      : null,
  ].filter((part) => part !== null);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The run a launch names, from its arguments: the agent's `@scope/name` (`invoke_operation`'s
 * `path_params`, `start_run`'s `scope` / `name`), an inline run's manifest name, or the agent
 * `continue_run` names, maybe without its scope: `packageId`, the run's own once known, is then
 * its whole name, but for an inline run, whose package is made for it alone. Without arguments (its
 * call was lost), that package is all there is. `undefined` when they name none.
 */
export function runCallLabel(args: unknown, packageId?: string): string | undefined {
  const agentId = packageId?.startsWith(`@${INLINE_SHADOW_SCOPE}/`) ? undefined : packageId;
  const record = asRecordOrNull(args);
  if (!record) return agentId;
  const path = asRecordOrNull(record.path_params);
  const scope = nonEmpty(path?.scope) ?? nonEmpty(record.scope);
  const name = nonEmpty(path?.name) ?? nonEmpty(record.name);
  if (scope && name) return `${scope}/${name}`;
  const agent = nonEmpty(record.agent);
  if (agent) return agentId ?? agent;
  const manifest = asRecordOrNull(record.manifest);
  return nonEmpty(manifest?.display_name) ?? nonEmpty(manifest?.name);
}

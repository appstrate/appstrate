// SPDX-License-Identifier: Apache-2.0

/** What an integration's « Utilisation » shows, as its address holds it: the one reader and the one writer. */

import type { IntegrationUsage } from "../hooks/use-integration-usage";
import { isPackageId } from "./agent-filter";
import { CALLER_LABELS } from "./integration-calls";
import { readList } from "./list-params";
import { SPACE_PARAM } from "./space-filter";
import { dayOfPeriod, USAGE_PERIODS, type UsagePeriod } from "./usage-period";

export type CallOrigin = IntegrationUsage["callers"][number]["origin"];

const DEFAULT_PERIOD: UsagePeriod = "30d";
/** The names the API takes (`observedToolNameSchema`, whose module is not one for the browser). */
const isToolName = (name: string) => name !== "" && name.length <= 128 && !name.includes("\0");
/** The call open in the panel over the list: a change of view leaves it behind. */
export const CALL_PARAM = "call";

export interface UsageView {
  /** The filters below belong to the calls: the summary has the period alone. */
  view: "summary" | "calls";
  period: UsagePeriod;
  /** A calendar day of the period. */
  day?: string;
  tool?: string;
  /** An agent's package id, or an origin that names no agent. */
  caller?: string;
  /** None: every space the page covers. */
  spaces: readonly string[];
  failed: boolean;
}

export const NO_FILTER = {
  day: undefined,
  tool: undefined,
  caller: undefined,
  spaces: [],
  failed: false,
} satisfies Partial<UsageView>;

const isOrigin = (value: string): value is CallOrigin => Object.keys(CALLER_LABELS).includes(value);

const dayIn = (day: string | null | undefined, period: UsagePeriod, now: number, zone: string) =>
  day && dayOfPeriod(day, period, now, zone) ? day : undefined;

/** `view` after a change; a day the new period does not hold goes, and a space not `offered`. */
export function changeUsageView(
  view: UsageView,
  patch: Partial<UsageView>,
  offered: readonly string[],
  now: number,
  timeZone: string,
): UsageView {
  const next = { ...view, ...patch };
  return {
    ...next,
    day: dayIn(next.day, next.period, now, timeZone),
    spaces: next.spaces.filter((id) => offered.includes(id)),
  };
}

/** A value the page cannot show reads as absent; `offered`: the spaces it may narrow to. */
export function readUsageView(
  params: URLSearchParams,
  offered: readonly string[],
  now: number,
  timeZone: string,
): UsageView {
  const period = readList(params.get("period"), USAGE_PERIODS)[0] ?? DEFAULT_PERIOD;
  if (params.get("view") !== "calls") return { view: "summary", period, ...NO_FILTER };
  const tool = params.get("tool");
  const caller = params.get("caller");
  return {
    view: "calls",
    period,
    day: dayIn(params.get("day"), period, now, timeZone),
    tool: tool !== null && isToolName(tool) ? tool : undefined,
    caller: caller && (isPackageId(caller) || isOrigin(caller)) ? caller : undefined,
    spaces: [...new Set(readList(params.get(SPACE_PARAM), offered))],
    failed: params.get("failed") === "true",
  };
}

/** The address of `view` on the page open at `params`, whose other panels keep theirs. */
export function usageHref(params: URLSearchParams, view: UsageView): string {
  const next = new URLSearchParams(params);
  next.delete(CALL_PARAM);
  const calls = view.view === "calls";
  const own = {
    view: calls && "calls",
    period: view.period !== DEFAULT_PERIOD && view.period,
    day: calls && view.day,
    tool: calls && view.tool,
    caller: calls && view.caller,
    [SPACE_PARAM]: calls && view.spaces.join(","),
    failed: calls && view.failed && "true",
  };
  for (const [name, value] of Object.entries(own)) {
    if (value) next.set(name, value);
    else next.delete(name);
  }
  const search = next.toString();
  return `${search && `?${search}`}#usage`;
}

export interface CallFilters {
  tool_name?: string;
  agent_package_id?: string;
  origin?: CallOrigin;
  failed?: "true";
  spaceId?: string[];
}

/** The filters both reads take; the day is not one, it narrows the calls' period. */
export function callFilters({ tool, caller, spaces, failed }: UsageView): CallFilters {
  return {
    ...(tool && { tool_name: tool }),
    ...(caller && (isOrigin(caller) ? { origin: caller } : { agent_package_id: caller })),
    ...(failed && { failed: "true" }),
    ...(spaces.length > 0 && { spaceId: [...spaces] }),
  };
}

export const isNarrowed = (view: UsageView): boolean =>
  view.day !== undefined || Object.keys(callFilters(view)).length > 0;

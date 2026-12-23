// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

/** The number a run is told apart by; none for an inline run, alone of its agent and always 1. */
export function shownRunNumber(
  run: Pick<EnrichedRun, "runNumber" | "package_ephemeral">,
): number | null {
  return run.package_ephemeral ? null : (run.runNumber ?? null);
}

/** A run as another text names it: its agent, then its number when it has one to show. */
export function runReference(
  agentName: string,
  run: Pick<EnrichedRun, "runNumber" | "package_ephemeral">,
): string {
  const number = shownRunNumber(run);
  return number === null ? agentName : `${agentName} #${number}`;
}

/** `agentName` is the snapshot of the inline manifest's `display_name`; the caller localizes the fallback. */
export function inlineRunDisplayName(
  agentName: string | null | undefined,
  fallback: string,
): string {
  return agentName?.trim() || fallback;
}

/** Inline agents are 1:1 with their run, so their name is the page title; cataloged ones keep the numbered title. */
export function runPageTitle(params: {
  isInline: boolean;
  inlineName: string;
  numberedTitle: string;
}): string {
  return params.isInline ? params.inlineName : params.numberedTitle;
}

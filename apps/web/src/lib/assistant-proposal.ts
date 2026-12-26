// SPDX-License-Identifier: Apache-2.0

/** What the card of a change the assistant proposed works out from it. Pure. */

import type { AssistantProposal } from "../hooks/use-assistant";

export type ProposalChange = AssistantProposal["changes"][number];

/** What applying `changes` asks of the reader in their personal space, as the server judges it. */
export function proposalNeeds(changes: readonly ProposalChange[]): string[] {
  const needs = changes.flatMap((change) => {
    if (change.kind === "integration") {
      return change.after?.accounts.length
        ? ["agents:write", "integrations:connect"]
        : ["agents:write"];
    }
    if (change.kind === "schedule") {
      return [change.after ? "schedules:write" : "schedules:delete"];
    }
    return [];
  });
  return [...new Set(needs)];
}

type Access = NonNullable<Extract<ProposalChange, { kind: "integration" }>["after"]>;

/**
 * Whether a change of the card already lists these accounts and tools. One that differs in anything
 * is listed again: the scheduled run gets what is written under it.
 */
export function detailsAccess(changes: readonly ProposalChange[], access: Access): boolean {
  const said = ({ tools, api_access, accounts }: Access) =>
    JSON.stringify([tools, api_access, accounts]);
  return changes.some(
    (change) =>
      change.kind === "integration" &&
      change.id === access.id &&
      change.after !== null &&
      said(change.after) === said(access),
  );
}

export interface TextLine {
  state: "same" | "removed" | "added";
  text: string;
}

/** Beyond it, a text rewritten line by line is shown as replaced whole rather than compared. */
const MAX_COMPARED = 1_000_000;

/** `after` read against `before`, line by line: what one alone holds is marked, struck first. */
export function changedLines(before: string, after: string): TextLine[] {
  const old = before ? before.split("\n") : [];
  const next = after ? after.split("\n") : [];
  const shortest = Math.min(old.length, next.length);
  let head = 0;
  while (head < shortest && old[head] === next[head]) head++;
  let tail = 0;
  while (tail < shortest - head && old[old.length - 1 - tail] === next[next.length - 1 - tail])
    tail++;
  return [
    ...marked("same", next.slice(0, head)),
    ...compared(old.slice(head, old.length - tail), next.slice(head, next.length - tail)),
    ...marked("same", next.slice(next.length - tail)),
  ];
}

const marked = (state: TextLine["state"], from: readonly string[]) =>
  from.map((text): TextLine => ({ state, text }));

/** Their longest common subsequence is what did not change. */
function compared(old: readonly string[], next: readonly string[]): TextLine[] {
  if (old.length * next.length > MAX_COMPARED) {
    return [...marked("removed", old), ...marked("added", next)];
  }
  // shared[i][j]: how many lines `old` from i and `next` from j have in common.
  const shared = Array.from({ length: old.length + 1 }, () => new Uint32Array(next.length + 1));
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = next.length - 1; j >= 0; j--) {
      shared[i]![j] =
        old[i] === next[j]
          ? shared[i + 1]![j + 1]! + 1
          : Math.max(shared[i + 1]![j]!, shared[i]![j + 1]!);
    }
  }
  const lines: TextLine[] = [];
  let i = 0;
  let j = 0;
  while (i < old.length || j < next.length) {
    if (i < old.length && j < next.length && old[i] === next[j]) {
      lines.push({ state: "same", text: next[j]! });
      i++;
      j++;
    } else if (i < old.length && shared[i + 1]![j]! >= (shared[i]![j + 1] ?? 0)) {
      lines.push({ state: "removed", text: old[i++]! });
    } else lines.push({ state: "added", text: next[j++]! });
  }
  return lines;
}

/** The items of either list, those only one holds marked; plain when there is nothing to compare. */
export function changedItems(before: readonly string[] | null, after: readonly string[]) {
  const gone = (before ?? []).filter((text) => !after.includes(text));
  return [
    ...marked("removed", gone),
    ...after.flatMap((text) => marked(before && !before.includes(text) ? "added" : "same", [text])),
  ];
}

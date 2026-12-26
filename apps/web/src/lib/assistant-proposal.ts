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

/** `after` read against `before`: the lines between their common beginning and end changed. */
export function changedLines(before: string, after: string): TextLine[] {
  const old = before ? before.split("\n") : [];
  const next = after ? after.split("\n") : [];
  const shortest = Math.min(old.length, next.length);
  let head = 0;
  while (head < shortest && old[head] === next[head]) head++;
  let tail = 0;
  while (tail < shortest - head && old[old.length - 1 - tail] === next[next.length - 1 - tail])
    tail++;
  const lines = (state: TextLine["state"], from: string[]) => from.map((text) => ({ state, text }));
  return [
    ...lines("same", next.slice(0, head)),
    ...lines("removed", old.slice(head, old.length - tail)),
    ...lines("added", next.slice(head, next.length - tail)),
    ...lines("same", next.slice(next.length - tail)),
  ];
}

/** The items of either list, those only one holds marked; plain when there is nothing to compare. */
export function changedItems(before: readonly string[] | null, after: readonly string[]) {
  const lines: TextLine[] = after.map((text) => ({
    state: before && !before.includes(text) ? "added" : "same",
    text,
  }));
  const gone = (before ?? []).filter((text) => !after.includes(text));
  return [...lines, ...gone.map((text): TextLine => ({ state: "removed", text }))];
}

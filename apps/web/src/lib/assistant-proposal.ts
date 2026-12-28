// SPDX-License-Identifier: Apache-2.0

/** What the card of a change the assistant proposed works out from it. Pure. */

import { diffArrays } from "diff";
import type { AssistantProposal } from "../hooks/use-assistant";

export type ProposalChange = AssistantProposal["changes"][number];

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

/** Beyond this many lines changed, a text is shown as replaced whole rather than compared. */
const MAX_CHANGED_LINES = 1_000;

const linesOf = (text: string) => (text ? text.split("\n") : []);

const marked = (state: TextLine["state"], from: readonly string[]) =>
  from.map((text): TextLine => ({ state, text }));

/** `after` read against `before`, line by line: what one alone holds is marked, struck first. */
export function changedLines(before: string, after: string): TextLine[] {
  const [old, next] = [linesOf(before), linesOf(after)];
  const parts = diffArrays(old, next, { maxEditLength: MAX_CHANGED_LINES });
  if (!parts) return [...marked("removed", old), ...marked("added", next)];
  return parts.flatMap(({ removed, added, value }) =>
    marked(removed ? "removed" : added ? "added" : "same", value),
  );
}

/** The items of either list, those only one holds marked; plain when there is nothing to compare. */
export function changedItems(before: readonly string[] | null, after: readonly string[]) {
  const gone = (before ?? []).filter((text) => !after.includes(text));
  return [
    ...marked("removed", gone),
    ...after.flatMap((text) => marked(before && !before.includes(text) ? "added" : "same", [text])),
  ];
}

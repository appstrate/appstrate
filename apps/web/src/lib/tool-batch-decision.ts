// SPDX-License-Identifier: Apache-2.0

/**
 * One decision on many tools waiting for the organization: the tools it can cover, how they are
 * grouped and picked, and the writes it makes.
 */

import { asRecord } from "@appstrate/core/safe-json";
import { ApiError } from "../api/errors";
import {
  reviewItems,
  reviewKey,
  type ReviewItem,
  type ToolAdmission,
  type ToolDefinition,
  type ToolPolicy,
} from "./integration-tool-policy";
import { definitionDescription } from "./org-tool-governance";

/** One pending tool the organization can approve, whatever the number of definitions it waits at. */
export interface BatchTool {
  name: string;
  description: string | null;
  /** Annotated read-only at every definition waiting. It groups the tool, it never approves it. */
  readOnly: boolean;
  /** The approval its definitions replace; `null` for a new tool. */
  approved: ReviewItem["approved"];
  permissions: Readonly<Record<string, readonly string[]>> | undefined;
  /** Each definition waiting; one past the size cap is shown but never sent. */
  items: ReviewItem[];
}

/** A pending tool no approval can cover: no listing holds it, or none kept its definition. */
export interface UndecidableTool {
  name: string;
  reason: "notListed" | "tooLarge";
}

function isReadOnly(definition: ToolDefinition): boolean {
  const annotations = asRecord(asRecord(definition).annotations);
  return annotations.readOnlyHint === true && annotations.destructiveHint !== true;
}

export interface ToolBatch {
  tools: BatchTool[];
  undecidable: UndecidableTool[];
}

/** The organization's pending tools: those a decision can approve, and those it cannot. */
export function toolBatch(policy: Pick<ToolPolicy, "tools" | "listed" | "approvals">): ToolBatch {
  const tools: BatchTool[] = [];
  const undecidable: UndecidableTool[] = [];
  for (const { name, organization_status, policy: declared } of policy.tools) {
    if (organization_status !== "pending") continue;
    const items = reviewItems([name], policy);
    const shown = items.find((item) => item.definition !== null);
    if (!shown) {
      const listed = items.some((item) => item.fingerprint !== null);
      undecidable.push({ name, reason: listed ? "tooLarge" : "notListed" });
      continue;
    }
    tools.push({
      name,
      description: definitionDescription(shown.definition),
      readOnly: items.every((item) => isReadOnly(item.definition)),
      approved: shown.approved,
      permissions: declared?.required_scopes,
      items,
    });
  }
  return { tools, undecidable };
}

export interface ToolBatchGroup {
  id: "readOnly" | "write";
  tools: BatchTool[];
}

/** The read-only tools, then the others; a group without a tool is left out. */
export function groupBatchTools(tools: readonly BatchTool[]): ToolBatchGroup[] {
  const groups: ToolBatchGroup[] = [
    { id: "readOnly", tools: tools.filter((tool) => tool.readOnly) },
    { id: "write", tools: tools.filter((tool) => !tool.readOnly) },
  ];
  return groups.filter((group) => group.tools.length > 0);
}

/** A batch on screen: frozen, so that a decision covers what was shown and nothing else. */
export interface ToolBatchReview {
  batch: ToolBatch;
  unticked: ReadonlySet<string>;
  /** The settled decision this batch comes after, by its `submittedAt`. */
  decidedAt: number;
  /** A decision settled since the first display. */
  decided: boolean;
}

/** A decision's mutation: when it was last sent (`0` for never), its state and its refusals. */
export interface ToolDecisionState {
  isPending: boolean;
  submittedAt: number;
  /** Absent once the write failed. */
  data?: { refused: readonly RefusedTool[] };
}

/** The definitions a tool waits at, as one comparable value. */
const definitionsOf = (tool: BatchTool) => tool.items.map(reviewKey).sort().join("\n");

/**
 * The review to show for the tools waiting now (`live`; `null` while they are being read). The
 * first display ticks everything. Once a decision settles, the list is what still waits, ticked
 * only where it was, at the same definitions and not refused: a failed write keeps the selection,
 * and nothing the reader was not shown is carried along.
 */
export function followToolBatch(
  review: ToolBatchReview | null,
  live: ToolBatch | null,
  { isPending, submittedAt, data }: ToolDecisionState,
): ToolBatchReview | null {
  if (!live) return null;
  if (!review) return { batch: live, unticked: new Set(), decidedAt: submittedAt, decided: false };
  const settled = !isPending && submittedAt !== review.decidedAt;
  // An empty list has nothing to protect: the first tools to come take its place.
  const filled = review.batch.tools.length === 0 && live.tools.length > 0;
  if (!settled && !filled) return review;
  const decided = review.decided || settled;
  const refused = new Set(data?.refused.map((tool) => tool.name));
  const kept = new Set(
    splitBySelection(review.batch.tools, review.unticked)
      .selected.filter((tool) => !refused.has(tool.name))
      .map(definitionsOf),
  );
  const unticked = decided ? live.tools.filter((tool) => !kept.has(definitionsOf(tool))) : [];
  return {
    batch: live,
    unticked: new Set(unticked.map((tool) => tool.name)),
    decidedAt: settled ? submittedAt : review.decidedAt,
    decided,
  };
}

/** The names left unticked once `names` are ticked, or not. */
export function withTicked(
  unticked: ReadonlySet<string>,
  names: readonly string[],
  ticked: boolean,
): ReadonlySet<string> {
  const next = new Set(unticked);
  for (const name of names) {
    if (ticked) next.delete(name);
    else next.add(name);
  }
  return next;
}

/** The tools ticked, and the others. */
export function splitBySelection(
  tools: readonly BatchTool[],
  unticked: ReadonlySet<string>,
): { selected: BatchTool[]; unselected: BatchTool[] } {
  return {
    selected: tools.filter((tool) => !unticked.has(tool.name)),
    unselected: tools.filter((tool) => unticked.has(tool.name)),
  };
}

export function selectionState(
  tools: readonly BatchTool[],
  unticked: ReadonlySet<string>,
): "all" | "some" | "none" {
  const { selected, unselected } = splitBySelection(tools, unticked);
  if (selected.length === 0) return "none";
  return unselected.length === 0 ? "all" : "some";
}

export interface ToolApprovalItem {
  name: string;
  fingerprint: string;
}

/** What approving `tools` sends: each at every definition shown. */
export function approvalsOf(tools: readonly BatchTool[]): ToolApprovalItem[] {
  return tools.flatMap(({ name, items }) =>
    items.flatMap(({ fingerprint, definition }) =>
      fingerprint !== null && definition !== null ? [{ name, fingerprint }] : [],
    ),
  );
}

/** The 409s that name the tools at fault: the others of the request can still be approved. */
const APPROVAL_REFUSAL_CODES = [
  "tool_snapshot_stale",
  "tool_definition_unavailable",
  "tool_approvals_limit",
  "tool_hidden",
] as const;
export type ApprovalRefusalCode = (typeof APPROVAL_REFUSAL_CODES)[number];

/** A tool the server would not approve: it still waits for a decision. */
export interface RefusedTool {
  name: string;
  code: ApprovalRefusalCode;
}

function refusedTools(error: unknown, sent: readonly ToolApprovalItem[]): RefusedTool[] {
  if (!(error instanceof ApiError) || error.status !== 409) return [];
  const code = APPROVAL_REFUSAL_CODES.find((candidate) => candidate === error.code);
  const named = error.details?.tools;
  if (!code || !Array.isArray(named)) return [];
  return [...new Set(sent.map((tool) => tool.name))]
    .filter((name) => named.includes(name))
    .map((name) => ({ name, code }));
}

export interface ToolBatchDecision {
  approve: readonly ToolApprovalItem[];
  block: readonly string[];
  /** The rule to set for the tools to come; absent: left as it is. */
  rule?: ToolAdmission;
}

export interface ToolDecisionSenders {
  approve: (tools: ToolApprovalItem[]) => Promise<unknown>;
  block: (names: string[]) => Promise<unknown>;
  setRule: (rule: ToolAdmission) => Promise<unknown>;
}

/** The most tools one approval or block request takes. */
const MAX_TOOLS_PER_REQUEST = 100;

function chunksOf<T>(items: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += MAX_TOOLS_PER_REQUEST) {
    chunks.push(items.slice(start, start + MAX_TOOLS_PER_REQUEST));
  }
  return chunks;
}

/**
 * Writes a decision, answering the tools the server refused to approve. The blocks go first: the
 * rule `auto` approves every tool still pending, those being blocked included. For the same reason
 * the rule is not written once a tool was refused: it would approve a definition nobody was shown.
 */
export async function writeToolDecision(
  { approve, block, rule }: ToolBatchDecision,
  send: ToolDecisionSenders,
): Promise<{ refused: RefusedTool[] }> {
  for (const names of chunksOf(block)) await send.block(names);

  const refused = new Map<string, RefusedTool>();
  for (const chunk of chunksOf(approve)) {
    let rest = chunk.filter((tool) => !refused.has(tool.name));
    while (rest.length > 0) {
      try {
        await send.approve(rest);
        break;
      } catch (error) {
        // A refused request approved nothing: without the tools it names, it is sent again.
        const named = refusedTools(error, rest);
        if (named.length === 0) throw error;
        for (const tool of named) refused.set(tool.name, tool);
        rest = rest.filter((tool) => !refused.has(tool.name));
      }
    }
  }

  if (rule !== undefined && refused.size === 0) await send.setRule(rule);
  return { refused: [...refused.values()] };
}

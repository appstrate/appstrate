// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's tools as the organization governs them, on its sheet's « Outils » tab: each
 * tool's state at the organization's level, its group (read / write / destructive, from the server's
 * own annotations), the scopes a connection asks for, and the review queue's reading of a
 * definition (its parameters, what changed since the approval).
 */

import { toolKind, type ToolKind } from "@appstrate/core/integration";
import { asRecord } from "@appstrate/core/safe-json";
import {
  latestApprovals,
  reviewKey,
  type ReviewItem,
  type ToolAdmission,
  type ToolDefinition,
  type ToolPolicy,
} from "./integration-tool-policy";
import type { ToolStatus } from "./tool-status";

const TOOL_KINDS = ["read", "write", "destructive"] as const satisfies readonly ToolKind[];

/** Who decided and when; `by` null: nobody (an automatic approval, or a deleted author). */
export interface ToolDecision {
  by: string | null;
  at: string;
}

export interface OrgToolRow {
  name: string;
  description?: string;
  /** `draft`: declared by the draft, not in the saved catalog. */
  status: ToolStatus;
  /** A pending tool an approval covered at another definition. */
  changed: boolean;
  kind: ToolKind;
  permissions?: Readonly<Record<string, readonly string[]>>;
  approval: ToolDecision | null;
  block: ToolDecision | null;
}

/**
 * The tab's rows, as judged for the organization (a space's own block is not the organization's),
 * filed by the definition listed now, else the one last approved. `drafted`: the draft's scopes per
 * tool, which replace the saved ones and add the tools the saved catalog does not list yet.
 */
export function orgToolRows({
  policy,
  drafted,
}: {
  policy: Pick<ToolPolicy, "tools" | "listed" | "approvals">;
  drafted?: ReadonlyMap<string, Readonly<Record<string, readonly string[]>>>;
}): OrgToolRow[] {
  const latest = latestApprovals(policy.approvals);
  const definitionOf = (name: string): ToolDefinition =>
    policy.listed.find((l) => l.name === name && l.definition !== null)?.definition ??
    latest.get(name)?.definition ??
    null;
  const rows: OrgToolRow[] = policy.tools.map((tool) => {
    const block = tool.block?.level === "organization" ? tool.block : null;
    return {
      name: tool.name,
      description: tool.description,
      status: tool.organization_status,
      changed: tool.organization_status === "pending" && tool.modified,
      kind: toolKind(definitionOf(tool.name)?.annotations),
      permissions: drafted ? drafted.get(tool.name) : tool.policy?.required_scopes,
      approval: tool.approval
        ? { by: tool.approval.approved_by, at: tool.approval.approved_at }
        : null,
      block: block ? { by: block.blocked_by, at: block.blocked_at } : null,
    };
  });
  const saved = new Set(policy.tools.map((tool) => tool.name));
  for (const [name, permissions] of drafted ?? []) {
    if (saved.has(name)) continue;
    rows.push({
      name,
      status: "draft",
      changed: false,
      kind: "destructive",
      permissions,
      approval: null,
      block: null,
    });
  }
  return rows;
}

/** The non-empty groups, in `TOOL_KINDS` order, each keeping the catalog's order. */
export function groupRows<R extends Pick<OrgToolRow, "kind">>(
  rows: readonly R[],
): { kind: ToolKind; rows: R[] }[] {
  return TOOL_KINDS.map((kind) => ({ kind, rows: rows.filter((row) => row.kind === kind) })).filter(
    (group) => group.rows.length > 0,
  );
}

/**
 * A row's deeds the tab offers. `drafted`: the tools the draft declares, when the reader writes it;
 * `saved`: those the saved package declares, whose approval the server refuses to withdraw.
 */
export function toolRowDeeds(
  row: Pick<OrgToolRow, "name" | "approval">,
  context: {
    drafted: ReadonlySet<string> | null;
    toDeclare: readonly string[];
    saved: ReadonlySet<string>;
    decides: boolean;
  },
): { editScopes: boolean; declare: boolean; removePolicy: boolean; revoke: boolean } {
  const { drafted, toDeclare, saved, decides } = context;
  return {
    editScopes: drafted !== null,
    declare: drafted !== null && toDeclare.includes(row.name),
    removePolicy: drafted?.has(row.name) ?? false,
    revoke: decides && row.approval !== null && !saved.has(row.name),
  };
}

/**
 * The scopes a connection asks for, per auth: the auth's own, plus those of every tool agents may
 * call. A blocked tool asks for nothing.
 */
export function requestedScopes(
  rows: readonly OrgToolRow[],
  authScopes: Readonly<Record<string, readonly string[]>>,
): { auth: string; scopes: string[] }[] {
  const byAuth = new Map<string, Set<string>>();
  const add = (auth: string, scopes: readonly string[]) => {
    const set = byAuth.get(auth) ?? new Set<string>();
    for (const scope of scopes) set.add(scope);
    byAuth.set(auth, set);
  };
  for (const [auth, scopes] of Object.entries(authScopes)) add(auth, scopes);
  for (const row of rows) {
    if (row.status !== "available") continue;
    for (const [auth, scopes] of Object.entries(row.permissions ?? {})) add(auth, scopes);
  }
  return [...byAuth]
    .filter(([, scopes]) => scopes.size > 0)
    .map(([auth, scopes]) => ({ auth, scopes: [...scopes].sort() }));
}

export type QueueDecision = "approved" | "blocked";

export interface QueueState {
  current: string;
  decided: ReadonlyMap<string, QueueDecision>;
}

/** The queue's next tool after `key` not decided yet, wrapping around; `null` once all are. */
export function nextUndecided(
  items: readonly ReviewItem[],
  decided: ReadonlyMap<string, QueueDecision>,
  key: string,
): string | null {
  const at = items.findIndex((item) => reviewKey(item) === key);
  for (let step = 1; step <= items.length; step += 1) {
    const item = items[(at + step + items.length) % items.length];
    if (item && !decided.has(reviewKey(item))) return reviewKey(item);
  }
  return null;
}

/**
 * The queue once `keys` are decided: the reader moves on only if still on a decided tool (a move
 * made while the write ran stands); `current` is `null` once every tool is decided.
 */
export function afterDecision(
  items: readonly ReviewItem[],
  state: QueueState,
  kind: QueueDecision,
  keys: readonly string[],
): { current: string | null; decided: ReadonlyMap<string, QueueDecision> } {
  const decided = new Map(state.decided);
  for (const key of keys) decided.set(key, kind);
  const following = nextUndecided(items, decided, state.current);
  const moves = following === null || keys.includes(state.current);
  return { current: moves ? following : state.current, decided };
}

/** A approve, B block, J next, K previous. */
export type ReviewShortcut = "approve" | "block" | "next" | "previous";

/** `null` for any other key, one typed with a modifier, or one typed in a field. */
export function reviewShortcut(event: {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  target?: { tagName?: string; isContentEditable?: boolean } | null;
}): ReviewShortcut | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  const tag = event.target?.tagName?.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select" || event.target?.isContentEditable)
    return null;
  switch (event.key.toLowerCase()) {
    case "a":
      return "approve";
    case "b":
      return "block";
    case "j":
      return "next";
    case "k":
      return "previous";
    default:
      return null;
  }
}

export interface ToolParam {
  name: string;
  type: string;
  required: boolean;
  description: string;
}

function schemaType(schema: Record<string, unknown>): string {
  const type = schema.type;
  if (typeof type === "string") return type;
  if (Array.isArray(type)) return type.filter((t) => typeof t === "string").join(" | ");
  if (Array.isArray(schema.enum)) return "enum";
  return "—";
}

function toolParams(definition: ToolDefinition | undefined): ToolParam[] {
  const schema = asRecord(asRecord(definition).inputSchema);
  const properties = asRecord(schema.properties);
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((name): name is string => typeof name === "string")
      : [],
  );
  return Object.entries(properties).map(([name, value]) => {
    const property = asRecord(value);
    return {
      name,
      type: schemaType(property),
      required: required.has(name),
      description: typeof property.description === "string" ? property.description : "",
    };
  });
}

/** A parameter row of a comparison: `added`, `changed`, `removed`, or `null` when unchanged. */
export interface ParamRow extends ToolParam {
  change: "added" | "changed" | "removed" | null;
}

/**
 * The parameters of `current`, each marked against `previous` (the approved definition), then the
 * ones `previous` had and `current` dropped. Without `previous`, nothing is marked.
 */
export function paramRows(
  current: ToolDefinition | undefined,
  previous: ToolDefinition | undefined | null,
): ParamRow[] {
  const now = toolParams(current);
  if (previous === null || previous === undefined) {
    return now.map((param) => ({ ...param, change: null }));
  }
  const before = new Map(toolParams(previous).map((param) => [param.name, param]));
  const rows: ParamRow[] = now.map((param) => {
    const old = before.get(param.name);
    if (!old) return { ...param, change: "added" };
    const same =
      old.type === param.type &&
      old.required === param.required &&
      old.description === param.description;
    return { ...param, change: same ? null : "changed" };
  });
  const kept = new Set(now.map((param) => param.name));
  for (const old of before.values()) {
    if (!kept.has(old.name)) rows.push({ ...old, change: "removed" });
  }
  return rows;
}

export function definitionDescription(definition: ToolDefinition | undefined): string | null {
  const description = asRecord(definition).description;
  return typeof description === "string" && description.trim() !== "" ? description : null;
}

/**
 * The tools a change to `rule` approves at once, as the platform does: a pending definition it can
 * read and the rule admits (`auto` any, `read_only` one its server annotates read-only). A tool
 * listed at several definitions takes the most dangerous kind among those admitted.
 */
export function admittedByRule(
  items: readonly ReviewItem[],
  rule: ToolAdmission,
): { name: string; kind: ToolKind }[] {
  const admitted = new Map<string, ToolKind>();
  for (const item of items) {
    if (item.definition === null) continue;
    const kind = toolKind(item.definition.annotations);
    if (rule !== "auto" && !(rule === "read_only" && kind === "read")) continue;
    const kept = admitted.get(item.name);
    if (!kept || TOOL_KINDS.indexOf(kind) > TOOL_KINDS.indexOf(kept)) admitted.set(item.name, kind);
  }
  return [...admitted].map(([name, kind]) => ({ name, kind }));
}

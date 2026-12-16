// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's tools as the organization governs them, on its sheet's « Outils » tab: each
 * tool's state at the organization's level, its group (read / write / destructive, from the server's
 * own annotations), the scopes a connection asks for, and the review queue's reading of a
 * definition (its parameters, what changed since the approval).
 */

import { asRecord } from "@appstrate/core/safe-json";
import {
  latestApprovals,
  reviewKey,
  type CatalogRow,
  type ReviewItem,
  type ToolCatalogEntry,
  type ToolDefinition,
  type ToolPolicy,
} from "./integration-tool-policy";

/** Where a tool is shown, from its MCP `annotations`; a tool the server says nothing of is destructive. */
export type ToolKind = "read" | "write" | "destructive";

const TOOL_KINDS = ["read", "write", "destructive"] as const satisfies readonly ToolKind[];

/**
 * `readOnlyHint: true` → read; `destructiveHint: true` → destructive; `readOnlyHint: false` and not
 * destructive → write; nothing said (no annotation, no definition) → destructive. Only a literal
 * boolean counts: the annotations are the server's claims, never verified.
 */
export function toolKind(definition: ToolDefinition | undefined): ToolKind {
  const annotations = asRecord(asRecord(definition).annotations);
  if (annotations.destructiveHint === true) return "destructive";
  if (annotations.readOnlyHint === true) return "read";
  if (annotations.readOnlyHint === false) return "write";
  return "destructive";
}

/** A tool's state for the organization; `draft`: declared by the draft, not in the saved catalog. */
export type OrgToolStatus = "pending" | "available" | "blocked" | "missing" | "draft";

/** Who decided and when; `by` null: nobody (an automatic approval, or a deleted author). */
export interface ToolDecision {
  by: string | null;
  at: string;
}

/** One row of the tab. */
export interface OrgToolRow {
  name: string;
  description?: string;
  origin: ToolCatalogEntry["origin"] | "draft";
  status: OrgToolStatus;
  /** A pending tool an approval covered at another definition: « Définition modifiée ». */
  changed: boolean;
  kind: ToolKind;
  /** The definition listed now (the first listing carrying one), else the approved one. */
  definition: ToolDefinition;
  /** The scopes it requires per auth (the draft's when the reader edits it). */
  permissions?: Readonly<Record<string, readonly string[]>>;
  /** The newest approval of the organization. */
  approval: ToolDecision | null;
  /** The organization's block. */
  block: ToolDecision | null;
}

/**
 * The saved catalog read at the organization's level. With the organization's `policy` (read by
 * whoever decides), each listed tool is judged as the platform judges it: available at an approved
 * definition, or, holding no approval, when declared or on an open catalog; pending otherwise; an
 * organization block wins. Without it, the catalog's own statuses are kept, but a space's block,
 * which is not the organization's, reads as available. `drafted`: the scopes the draft declares
 * per tool, which replace the saved ones and add the tools the saved catalog does not list yet.
 */
export function orgToolRows({
  catalog,
  policy,
  open,
  drafted,
}: {
  catalog: readonly ToolCatalogEntry[];
  policy: Pick<ToolPolicy, "listed" | "approvals" | "blocks"> | null;
  /** The manifest allows undeclared tools (`allow_undeclared_tools`). */
  open: boolean;
  drafted?: ReadonlyMap<string, Readonly<Record<string, readonly string[]>>>;
}): OrgToolRow[] {
  const latest = latestApprovals(policy?.approvals ?? []);
  const approvedFingerprints = new Map<string, Set<string>>();
  for (const approval of policy?.approvals ?? []) {
    const set = approvedFingerprints.get(approval.tool_name) ?? new Set<string>();
    set.add(approval.fingerprint);
    approvedFingerprints.set(approval.tool_name, set);
  }
  const blocks = new Map(
    (policy?.blocks ?? [])
      .filter((block) => block.level === "organization")
      .map((block) => [block.tool_name, { by: block.blocked_by, at: block.blocked_at }]),
  );
  const listedOf = (name: string) => (policy?.listed ?? []).filter((l) => l.name === name);

  const judge = (entry: ToolCatalogEntry): Pick<OrgToolRow, "status" | "changed"> => {
    if (blocks.has(entry.name)) return { status: "blocked", changed: false };
    if (entry.status === "blocked" && entry.block_level === "organization")
      return { status: "blocked", changed: false };
    if (entry.status === "missing") return { status: "missing", changed: false };
    const listed = listedOf(entry.name);
    if (!policy || listed.length === 0) {
      if (entry.status === "pending") return { status: "pending", changed: entry.modified };
      return { status: "available", changed: false };
    }
    const approved = approvedFingerprints.get(entry.name);
    if (approved) {
      return listed.some((l) => approved.has(l.fingerprint))
        ? { status: "available", changed: false }
        : { status: "pending", changed: true };
    }
    return entry.origin === "declared" || open
      ? { status: "available", changed: false }
      : { status: "pending", changed: false };
  };

  const rows: OrgToolRow[] = catalog.map((entry) => {
    const listedDefinition = listedOf(entry.name).find((l) => l.definition !== null)?.definition;
    const approval = latest.get(entry.name);
    const definition = listedDefinition ?? approval?.definition ?? null;
    const block = blocks.get(entry.name) ?? null;
    return {
      name: entry.name,
      description: entry.description,
      origin: entry.origin,
      ...judge(entry),
      kind: toolKind(definition),
      definition,
      permissions: drafted ? drafted.get(entry.name) : entry.policy?.required_scopes,
      approval: approval ? { by: approval.approved_by, at: approval.approved_at } : null,
      block,
    };
  });
  const saved = new Set(catalog.map((entry) => entry.name));
  for (const [name, permissions] of drafted ?? []) {
    if (saved.has(name)) continue;
    rows.push({
      name,
      origin: "draft",
      status: "draft",
      changed: false,
      kind: "destructive",
      definition: null,
      permissions,
      approval: null,
      block: null,
    });
  }
  return rows;
}

/** The rows as the review reads a catalog: their names and the ones waiting. */
export function reviewCatalog(rows: readonly OrgToolRow[]): CatalogRow[] {
  return rows.flatMap((row) =>
    row.status === "draft" ? [] : [{ name: row.name, status: row.status }],
  );
}

/** Whether an agent may call the tool, for the organization. */
export const isAuthorized = (row: Pick<OrgToolRow, "status">): boolean =>
  row.status === "available";

/** The statuses the toolbar filters by, in its order (« Tous » is no filter). */
export const TOOL_FILTERS = ["pending", "available", "blocked", "missing"] as const;
export type ToolFilter = (typeof TOOL_FILTERS)[number];

/** How many rows each filter keeps. */
export function filterCounts(rows: readonly OrgToolRow[]): Record<ToolFilter, number> {
  const counts: Record<ToolFilter, number> = { pending: 0, available: 0, blocked: 0, missing: 0 };
  for (const row of rows) if (row.status !== "draft") counts[row.status] += 1;
  return counts;
}

/** The rows per group, in `TOOL_KINDS` order, each group's rows in the catalog's order. */
export function groupRows(rows: readonly OrgToolRow[]): { kind: ToolKind; rows: OrgToolRow[] }[] {
  return TOOL_KINDS.map((kind) => ({ kind, rows: rows.filter((row) => row.kind === kind) }));
}

/**
 * The scopes a connection asks for, per auth: the auth's own required scopes, plus those of every
 * tool agents may call. A blocked tool asks for nothing.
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
    if (!isAuthorized(row)) continue;
    for (const [auth, scopes] of Object.entries(row.permissions ?? {})) add(auth, scopes);
  }
  return [...byAuth]
    .filter(([, scopes]) => scopes.size > 0)
    .map(([auth, scopes]) => ({ auth, scopes: [...scopes].sort() }));
}

/** A switch moved on a row: what it asks for. Turning a tool off blocks it, after a confirmation. */
export function availabilityChange(
  row: Pick<OrgToolRow, "status" | "block">,
  checked: boolean,
): "block" | "unblock" | null {
  if (checked) return row.block ? "unblock" : null;
  return row.block ? null : "block";
}

// ─── The review queue ────────────────────────────────────────────

/** A decision the queue recorded on one of its tools. */
export type QueueDecision = "approved" | "blocked";

/**
 * The queue's tool to show after `key`: the next one not decided yet, wrapping around, else
 * `null` (every tool is decided).
 */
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

/** What a key pressed in the queue asks for: A approve, B block, J next, K previous. */
export type ReviewShortcut = "approve" | "block" | "next" | "previous";

/**
 * The shortcut of a key press in the queue, `null` for any other key, a key typed with a modifier,
 * or one typed in a field (an input, a text area, an editable region).
 */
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

/** One parameter of a tool, read from its input schema. */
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

/** The parameters a definition's `inputSchema` declares, in its order. */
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

/** A definition's description, `null` when it carries none. */
export function definitionDescription(definition: ToolDefinition | undefined): string | null {
  const description = asRecord(definition).description;
  return typeof description === "string" && description.trim() !== "" ? description : null;
}

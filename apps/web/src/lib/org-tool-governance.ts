// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's tools as the organization governs them, on its sheet's « Outils » tab: each
 * tool's state at the organization's level, the scopes a connection asks for, and the review
 * dialog's reading of a definition (its parameters, what changed since the approval).
 */

import { asRecord } from "@appstrate/core/safe-json";
import {
  type ReviewItem,
  type ToolAdmission,
  type ToolDefinition,
  type ToolPolicy,
} from "./integration-tool-policy";
import type { ToolStatus } from "./tool-status";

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
  permissions?: Readonly<Record<string, readonly string[]>>;
  approval: ToolDecision | null;
  block: ToolDecision | null;
}

/**
 * The tab's rows, as judged for the organization (a space's own block is not the organization's).
 * `drafted`: the draft's scopes per tool, which replace the saved ones and add the tools the saved
 * catalog does not list yet.
 */
export function orgToolRows({
  policy,
  drafted,
}: {
  policy: Pick<ToolPolicy, "tools">;
  drafted?: ReadonlyMap<string, Readonly<Record<string, readonly string[]>>>;
}): OrgToolRow[] {
  const rows: OrgToolRow[] = policy.tools.map((tool) => {
    const block = tool.block?.level === "organization" ? tool.block : null;
    return {
      name: tool.name,
      description: tool.description,
      status: tool.organization_status,
      changed: tool.organization_status === "pending" && tool.modified,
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
      permissions,
      approval: null,
      block: null,
    });
  }
  return rows;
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
 * Whether lifting the organization's block of a tool would only send it to review: what
 * `resolveEffectiveToolCatalog` (the API's) would call `pending`. `open`: undeclared tools are allowed.
 */
export function unblockNeedsReview(
  name: string,
  policy: Pick<ToolPolicy, "tools" | "listed" | "approvals">,
  open: boolean,
): boolean {
  const listed = policy.listed.filter((tool) => tool.name === name);
  if (listed.length === 0) return false;
  const approved = new Set(
    policy.approvals.filter((a) => a.tool_name === name).map((a) => a.fingerprint),
  );
  if (approved.size > 0) return !listed.some((tool) => approved.has(tool.fingerprint));
  return !open && policy.tools.find((tool) => tool.name === name)?.origin !== "declared";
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
 * The tools a change to `rule` approves at once, as the platform does: under `auto`, every pending
 * tool listed at a definition it can read.
 */
export function admittedByRule(items: readonly ReviewItem[], rule: ToolAdmission): string[] {
  if (rule !== "auto") return [];
  return [...new Set(items.filter((item) => item.definition !== null).map((item) => item.name))];
}

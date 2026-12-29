// SPDX-License-Identifier: Apache-2.0

/**
 * What the organization reviews of a remote integration's tools: the tools the server lists whose
 * definition no approval of the organization covers.
 */

import { asRecord } from "@appstrate/core/safe-json";
import type { paths } from "../api/client";
import type { ToolStatus } from "./tool-status";

/** The organization's tool policy: what was listed, its approvals and blocks, its rule. */
export type ToolPolicy =
  paths["/api/org-integrations/{scope}/{name}/tool-policy"]["get"]["responses"]["200"]["content"]["application/json"];

/** The organization's rule for the tools nobody decided on yet. */
export type ToolAdmission = ToolPolicy["tool_admission"];

/**
 * Whether the reader decides on a package's tools for the whole organization:
 * `org-integrations:configure`, or a writer of the package's home.
 */
export function decidesTools(
  can: (permission: string) => boolean,
  pkg: { home_writable?: boolean } | undefined,
): boolean {
  return can("org-integrations:configure") || pkg?.home_writable === true;
}

/** Each rule's title and consequence, spelled out so the locale audit sees every key. */
export const TOOL_ADMISSION_KEYS: Record<ToolAdmission, { title: string; description: string }> = {
  review: {
    title: "integrationTools.rule.review.title",
    description: "integrationTools.rule.review.description",
  },
  auto: {
    title: "integrationTools.rule.auto.title",
    description: "integrationTools.rule.auto.description",
  },
};

/** One entry of an integration's `tool_catalog`: a tool and what the working space can do with it. */
export type ToolCatalogEntry = NonNullable<
  paths["/api/integrations/{packageId}"]["get"]["responses"]["200"]["content"]["application/json"]["tool_catalog"]
>[number];

/** The slice of a catalog entry the policy reads; a catalog without a verdict leaves the rest out. */
export type CatalogRow = Pick<ToolCatalogEntry, "name"> &
  Partial<Pick<ToolCatalogEntry, "status" | "origin">>;

/** The tools of a catalog blocked in its space: they contribute no scope. */
export const blockedToolNames = (catalog: readonly CatalogRow[]): string[] =>
  catalog.filter((tool) => tool.status === "blocked").map((tool) => tool.name);

export type ToolDefinition = ToolPolicy["listed"][number]["definition"];

/** One tool awaiting a verdict. */
export interface ReviewItem {
  name: string;
  /** `null`: no stored listing carries the tool, so there is no definition to approve yet. */
  fingerprint: string | null;
  /** `null`: not listed, or past the snapshot's size cap and not kept. */
  definition: ToolDefinition;
  /** The definition approved before, when this one replaces it; `approved_by` null: automatic. */
  approved: {
    fingerprint: string;
    definition: ToolDefinition;
    approved_by: string | null;
    approved_at: string;
  } | null;
}

type Approval = ToolPolicy["approvals"][number];

/** The newest approval of each tool: the one the policy shows and a changed definition is compared to. */
export function latestApprovals(approvals: readonly Approval[]): Map<string, Approval> {
  const latest = new Map<string, Approval>();
  for (const approval of approvals) {
    const kept = latest.get(approval.tool_name);
    if (!kept || approval.approved_at > kept.approved_at) latest.set(approval.tool_name, approval);
  }
  return latest;
}

/**
 * The `pending` tools to review: one per listed definition no approval covers (two connections may
 * list two), and one without a definition for a tool no listing carries.
 */
export function reviewItems(
  pending: readonly string[],
  policy: Pick<ToolPolicy, "listed" | "approvals">,
): ReviewItem[] {
  const approvedFingerprints = new Set(
    policy.approvals.map((approval) => `${approval.tool_name}\0${approval.fingerprint}`),
  );
  const latest = latestApprovals(policy.approvals);
  const approvedOf = (name: string) => {
    const approval = latest.get(name);
    return approval
      ? {
          fingerprint: approval.fingerprint,
          definition: approval.definition,
          approved_by: approval.approved_by,
          approved_at: approval.approved_at,
        }
      : null;
  };
  return pending.flatMap((name): ReviewItem[] => {
    const listings = policy.listed.filter((listed) => listed.name === name);
    if (listings.length === 0) {
      return [{ name, fingerprint: null, definition: null, approved: approvedOf(name) }];
    }
    return listings
      .filter((listed) => !approvedFingerprints.has(`${name}\0${listed.fingerprint}`))
      .map((listed) => ({
        name,
        fingerprint: listed.fingerprint,
        definition: listed.definition,
        approved: approvedOf(name),
      }));
  });
}

/** A review's identity: the tool at the definition it waits with (one tool may list several). */
export function reviewKey(item: Pick<ReviewItem, "name" | "fingerprint">): string {
  return `${item.name}\0${item.fingerprint ?? ""}`;
}

/** A tool an agent can call: no verdict (a catalog without one) or `available`. */
export function isUsableToolStatus(status: ToolStatus | undefined): boolean {
  return status === undefined || status === "available";
}

/** A tool as the table shows it: its status (absent for a catalog without a verdict) and its scopes. */
interface ScopedTool {
  status?: ToolStatus;
  permissions?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Whether an integration has an OAuth auth: the only kind whose connection is made for a set of
 * scopes, so the only one where a tool without a declared permission is a risk.
 */
export function hasOAuthAuth(auths: readonly { type: string }[]): boolean {
  return auths.some((auth) => auth.type === "oauth2");
}

/**
 * Whether a tool an agent can call asks for no scope: its grant is unknown, so a connection made
 * for it may be refused upstream. The one predicate of the counter and of the picker's flag.
 */
export function isToolWithoutPermission(tool: ScopedTool): boolean {
  return (
    isUsableToolStatus(tool.status) &&
    Object.values(tool.permissions ?? {}).every((scopes) => scopes.length === 0)
  );
}

/**
 * The catalog's tools the integration does not declare yet (listed or approved only), minus those
 * the server no longer lists (`missing`): declaring a tool that is gone would only write a dead entry.
 */
export function declarableTools(catalog: readonly CatalogRow[]): string[] {
  return catalog
    .filter((tool) => tool.origin !== "declared" && tool.status !== "missing")
    .map((tool) => tool.name);
}

/** The manifest with an empty `tools_policy` entry appended per name not declared yet. */
export function declareTools(
  manifest: Record<string, unknown>,
  names: readonly string[],
): Record<string, unknown> {
  const policy = asRecord(manifest.tools_policy);
  const added = names.filter((name) => !Object.prototype.hasOwnProperty.call(policy, name));
  if (added.length === 0) return manifest;
  return {
    ...manifest,
    tools_policy: { ...policy, ...Object.fromEntries(added.map((name) => [name, {}])) },
  };
}

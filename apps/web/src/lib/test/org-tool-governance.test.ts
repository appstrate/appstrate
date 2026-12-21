// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ReviewItem, ToolPolicy } from "../integration-tool-policy";
import {
  admittedByRule,
  definitionDescription,
  orgToolRows,
  paramRows,
  requestedScopes,
  toolRowDeeds,
  unblockNeedsReview,
  type OrgToolRow,
} from "../org-tool-governance";

type PolicyTool = ToolPolicy["tools"][number];

/** A tool of the policy view, as the platform judged it. */
const tool = (
  name: string,
  organizationStatus: PolicyTool["organization_status"],
  extra: Partial<PolicyTool> = {},
): PolicyTool => ({
  name,
  status: organizationStatus,
  organization_status: organizationStatus,
  origin: "listed",
  modified: false,
  approval: null,
  block: null,
  ...extra,
});

const policy = (part: Partial<Pick<ToolPolicy, "tools">>): Pick<ToolPolicy, "tools"> => ({
  tools: [],
  ...part,
});

describe("orgToolRows", () => {
  it("reads the organization's verdict and its decisions", () => {
    const rows = orgToolRows({
      policy: policy({
        tools: [
          tool("moved", "pending", {
            origin: "approved",
            modified: true,
            approval: { approved_by: null, approved_at: "2026-12-01T00:00:00.000Z" },
          }),
          tool("unknown", "pending"),
          tool("stopped", "blocked", {
            block_level: "organization",
            block: {
              blocked_by: "u_2",
              blocked_at: "2026-12-02T00:00:00.000Z",
              level: "organization",
            },
          }),
          // Only the space blocks it: the organization's verdict stands, its block is not one.
          tool("here", "available", {
            status: "blocked",
            block_level: "space",
            block: { blocked_by: "u_3", blocked_at: "2026-12-03T00:00:00.000Z", level: "space" },
          }),
        ],
      }),
    });
    const by = Object.fromEntries(rows.map((row) => [row.name, row]));
    expect(by.moved).toMatchObject({ status: "pending", changed: true });
    expect(by.moved?.approval).toEqual({ by: null, at: "2026-12-01T00:00:00.000Z" });
    // A pending tool no approval covered is new.
    expect(by.unknown).toMatchObject({ status: "pending", changed: false });
    expect(by.stopped).toMatchObject({ status: "blocked" });
    expect(by.stopped?.block).toEqual({ by: "u_2", at: "2026-12-02T00:00:00.000Z" });
    expect(by.here).toMatchObject({ status: "available", block: null });
  });

  it("takes the draft's scopes and adds the tools only the draft declares", () => {
    const rows = orgToolRows({
      policy: policy({
        tools: [
          tool("search", "available", {
            origin: "declared",
            policy: { required_scopes: { a: ["x"] } },
          }),
        ],
      }),
      drafted: new Map([
        ["search", { a: ["y"] }],
        ["new_tool", { a: ["z"] }],
      ]),
    });
    expect(rows.map((row) => [row.name, row.status, row.permissions])).toEqual([
      ["search", "available", { a: ["y"] }],
      ["new_tool", "draft", { a: ["z"] }],
    ]);
  });
});

describe("toolRowDeeds", () => {
  const context = {
    drafted: new Set(["list_notes"]),
    toDeclare: ["export_note"],
    saved: new Set(["list_notes"]),
    decides: true,
  };
  const approved = { by: null, at: "2026-12-01T00:00:00.000Z" };

  it("declares a listed tool, removes a drafted one, edits every row's scopes", () => {
    expect(toolRowDeeds({ name: "export_note", approval: null }, context)).toEqual({
      editScopes: true,
      declare: true,
      removePolicy: false,
      revoke: false,
    });
    expect(toolRowDeeds({ name: "list_notes", approval: null }, context)).toMatchObject({
      declare: false,
      removePolicy: true,
    });
    expect(
      toolRowDeeds({ name: "list_notes", approval: null }, { ...context, drafted: null }),
    ).toMatchObject({ editScopes: false, declare: false, removePolicy: false });
  });

  it("withdraws an approval only of an approved tool the package does not declare", () => {
    expect(toolRowDeeds({ name: "export_note", approval: approved }, context).revoke).toBe(true);
    expect(toolRowDeeds({ name: "list_notes", approval: approved }, context).revoke).toBe(false);
    expect(toolRowDeeds({ name: "other", approval: null }, context).revoke).toBe(false);
    expect(
      toolRowDeeds({ name: "export_note", approval: approved }, { ...context, decides: false })
        .revoke,
    ).toBe(false);
  });
});

describe("unblockNeedsReview", () => {
  const needs = (
    origin: PolicyTool["origin"],
    listed: string[],
    approved: string[],
    open = false,
  ): boolean =>
    unblockNeedsReview(
      "x",
      {
        tools: [
          tool("other", "available", { origin: "declared" }),
          tool("x", "blocked", { origin }),
        ],
        // Another tool's listing and approval never count for this one.
        listed: [...listed.map((fingerprint) => ["x", fingerprint]), ["other", "a"]].map(
          ([name, fingerprint]) => ({ name: name!, fingerprint: fingerprint!, definition: {} }),
        ),
        approvals: [...approved.map((fingerprint) => ["x", fingerprint]), ["other", "b"]].map(
          ([name, fingerprint]) => ({
            tool_name: name!,
            fingerprint: fingerprint!,
            definition: {},
            approved_by: null,
            approved_at: "2026-12-01T00:00:00.000Z",
          }),
        ),
      },
      open,
    );

  // As the platform judges the tool once unblocked (`resolveEffectiveToolCatalog`).
  it.each([
    // origin, listed at, approved at, open catalog, needs a review
    ["listed", [], [], false, false],
    ["approved", [], ["a"], false, false],
    ["approved", ["a"], ["a"], false, false],
    ["approved", ["a", "b"], ["b"], false, false],
    ["approved", ["b"], ["a"], false, true],
    ["approved", ["b"], ["a"], true, true],
    ["declared", ["b"], ["a"], false, true],
    ["declared", ["a"], [], false, false],
    ["listed", ["a"], [], true, false],
    ["listed", ["a"], [], false, true],
  ] as const)(
    "%s, listed at %j, approved at %j, open %p: %p",
    (origin, listed, approved, open, expected) => {
      expect(needs(origin, [...listed], [...approved], open)).toBe(expected);
    },
  );
});

describe("requestedScopes", () => {
  it("unites the auth's own scopes and those of the tools agents may call, none of a blocked one", () => {
    const rows: OrgToolRow[] = (
      [
        ["available", { oauth: ["read", "write"] }],
        ["blocked", { oauth: ["admin"] }],
        ["pending", { oauth: ["delete"] }],
        ["available", { other: ["x"] }],
      ] as const
    ).map(([status, permissions], index) => ({
      name: `t${index}`,
      status,
      permissions,
      changed: false,
      approval: null,
      block: null,
    }));
    expect(requestedScopes(rows, { oauth: ["openid", "read"], empty: [] })).toEqual([
      { auth: "oauth", scopes: ["openid", "read", "write"] },
      { auth: "other", scopes: ["x"] },
    ]);
  });
});

describe("paramRows", () => {
  const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
    description: "Search",
    inputSchema: { type: "object", properties, required },
  });

  it("reads the parameters of the input schema, unmarked without an approved definition", () => {
    expect(
      paramRows(schema({ query: { type: "string", description: "Text" } }, ["query"]), null),
    ).toEqual([
      { name: "query", type: "string", required: true, description: "Text", change: null },
    ]);
  });

  it("marks what was added, changed and removed since the approved definition", () => {
    const previous = schema(
      { query: { type: "string" }, limit: { type: "number" }, page: { type: "integer" } },
      ["query"],
    );
    const current = schema(
      {
        query: { type: "string" },
        limit: { type: "string" },
        cursor: { type: ["string", "null"] },
      },
      ["query"],
    );
    expect(paramRows(current, previous).map((row) => [row.name, row.type, row.change])).toEqual([
      ["query", "string", null],
      ["limit", "string", "changed"],
      ["cursor", "string | null", "added"],
      ["page", "integer", "removed"],
    ]);
  });

  it("reads a definition's description, none when it is blank", () => {
    expect(definitionDescription({ description: "Search" })).toBe("Search");
    expect(definitionDescription({ description: "  " })).toBeNull();
    expect(definitionDescription(null)).toBeNull();
  });
});

describe("admittedByRule", () => {
  const item = (name: string, readable = true): ReviewItem => ({
    name,
    fingerprint: `fp-${name}`,
    definition: readable ? { description: name } : null,
    approved: null,
  });
  const items = [item("get"), item("edit"), item("get"), item("huge", false)];

  it("approves nothing under review", () => {
    expect(admittedByRule(items, "review")).toEqual([]);
  });

  it("under auto, names each tool with a readable definition once, never one past the size cap", () => {
    expect(admittedByRule(items, "auto")).toEqual(["get", "edit"]);
  });
});

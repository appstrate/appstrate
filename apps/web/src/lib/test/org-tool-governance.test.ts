// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ReviewItem, ToolPolicy } from "../integration-tool-policy";
import {
  admittedByRule,
  afterDecision,
  definitionDescription,
  groupRows,
  nextUndecided,
  orgToolRows,
  paramRows,
  requestedScopes,
  reviewShortcut,
  toolRowDeeds,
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

const listed = (name: string, fingerprint: string, definition: Record<string, unknown> = {}) => ({
  name,
  fingerprint,
  definition,
});
const approval = (name: string, fingerprint: string, definition: Record<string, unknown> = {}) => ({
  tool_name: name,
  fingerprint,
  definition,
  approved_by: "u_1",
  approved_at: "2026-12-01T00:00:00.000Z",
});
const policy = (
  part: Partial<Pick<ToolPolicy, "tools" | "listed" | "approvals">>,
): Pick<ToolPolicy, "tools" | "listed" | "approvals"> => ({
  tools: [],
  listed: [],
  approvals: [],
  ...part,
});

describe("orgToolRows", () => {
  it("reads the organization's verdict, its decisions and the definition listed now", () => {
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
        listed: [listed("moved", "fp-new", { annotations: { readOnlyHint: true } })],
        approvals: [approval("stopped", "fp-s", { annotations: { destructiveHint: false } })],
      }),
    });
    const by = Object.fromEntries(rows.map((row) => [row.name, row]));
    expect(by.moved).toMatchObject({ status: "pending", changed: true, kind: "read" });
    expect(by.moved?.approval).toEqual({ by: null, at: "2026-12-01T00:00:00.000Z" });
    // A pending tool no approval covered is new.
    expect(by.unknown).toMatchObject({ status: "pending", changed: false, kind: "destructive" });
    // Not listed: its approved definition files it.
    expect(by.stopped).toMatchObject({ status: "blocked", kind: "write" });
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

describe("groupRows", () => {
  it("returns the groups holding a tool, in order, each keeping the catalog's order", () => {
    const rows = orgToolRows({
      policy: policy({
        tools: [tool("b", "available"), tool("a", "available"), tool("c", "available")],
        listed: [
          listed("b", "1", { annotations: { readOnlyHint: true } }),
          listed("a", "2", { annotations: { readOnlyHint: true } }),
          listed("c", "3", { annotations: { destructiveHint: false } }),
        ],
      }),
    });
    expect(groupRows(rows).map((group) => [group.kind, group.rows.map((row) => row.name)])).toEqual(
      [
        ["read", ["b", "a"]],
        ["write", ["c"]],
      ],
    );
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
      kind: "read",
      approval: null,
      block: null,
    }));
    expect(requestedScopes(rows, { oauth: ["openid", "read"], empty: [] })).toEqual([
      { auth: "oauth", scopes: ["openid", "read", "write"] },
      { auth: "other", scopes: ["x"] },
    ]);
  });
});

describe("the review queue", () => {
  const item = (name: string, fingerprint: string) => ({ name, fingerprint }) as ReviewItem;
  const queue = [item("a", "1"), item("b", "2"), item("c", "3")];
  const key = (name: string, fingerprint: string) => `${name}\0${fingerprint}`;

  it("moves to the next tool not decided, wrapping around, none once all are decided", () => {
    expect(nextUndecided(queue, new Map(), key("a", "1"))).toBe(key("b", "2"));
    expect(nextUndecided(queue, new Map([[key("b", "2"), "approved"]]), key("a", "1"))).toBe(
      key("c", "3"),
    );
    expect(nextUndecided(queue, new Map([[key("a", "1"), "blocked"]]), key("c", "3"))).toBe(
      key("b", "2"),
    );
    const all = new Map(
      queue.map((entry) => [key(entry.name, entry.fingerprint!), "approved" as const]),
    );
    expect(nextUndecided(queue, all, key("a", "1"))).toBeNull();
  });

  it("keeps two quick decisions apart: a move made while a write ran stands", () => {
    // « a » approved, then the reader went on to « c » before the write answered.
    const first = afterDecision(queue, { current: key("c", "3"), decided: new Map() }, "approved", [
      key("a", "1"),
    ]);
    expect(first.current).toBe(key("c", "3"));
    expect([...first.decided]).toEqual([[key("a", "1"), "approved"]]);
    // « c » blocked from there: the reader moves on to the one left.
    const second = afterDecision(
      queue,
      { current: key("c", "3"), decided: first.decided },
      "blocked",
      [key("c", "3")],
    );
    expect(second.current).toBe(key("b", "2"));
    expect(second.decided.get(key("a", "1"))).toBe("approved");
    const last = afterDecision(
      queue,
      { current: key("b", "2"), decided: second.decided },
      "approved",
      [key("b", "2")],
    );
    expect(last.current).toBeNull();
  });

  it("reads A, B, J and K, never with a modifier nor while typing in a field", () => {
    expect(reviewShortcut({ key: "a" })).toBe("approve");
    expect(reviewShortcut({ key: "B" })).toBe("block");
    expect(reviewShortcut({ key: "j" })).toBe("next");
    expect(reviewShortcut({ key: "k" })).toBe("previous");
    expect(reviewShortcut({ key: "x" })).toBeNull();
    expect(reviewShortcut({ key: "a", metaKey: true })).toBeNull();
    expect(reviewShortcut({ key: "a", ctrlKey: true })).toBeNull();
    expect(reviewShortcut({ key: "a", target: { tagName: "INPUT" } })).toBeNull();
    expect(reviewShortcut({ key: "a", target: { tagName: "TEXTAREA" } })).toBeNull();
    expect(
      reviewShortcut({ key: "a", target: { tagName: "DIV", isContentEditable: true } }),
    ).toBeNull();
    expect(reviewShortcut({ key: "a", target: { tagName: "BUTTON" } })).toBe("approve");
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
  const item = (name: string, annotations: Record<string, unknown> | null): ReviewItem => ({
    name,
    fingerprint: `fp-${name}`,
    definition: annotations === null ? null : { annotations },
    approved: null,
  });
  const items = [
    item("get", { readOnlyHint: true }),
    item("edit", { destructiveHint: false }),
    item("wipe", {}),
    item("huge", null),
  ];

  it("approves nothing under review", () => {
    expect(admittedByRule(items, "review")).toEqual([]);
  });

  it("under read_only, approves the readable read-only definitions only", () => {
    expect(admittedByRule(items, "read_only")).toEqual([{ name: "get", kind: "read" }]);
  });

  it("under auto, approves every readable definition, never one past the size cap", () => {
    expect(admittedByRule(items, "auto")).toEqual([
      { name: "get", kind: "read" },
      { name: "edit", kind: "write" },
      { name: "wipe", kind: "destructive" },
    ]);
  });

  it("names a tool once, at the most dangerous kind its admitted definitions carry", () => {
    const twice = [item("get", { readOnlyHint: true }), item("get", {})];
    expect(admittedByRule(twice, "auto")).toEqual([{ name: "get", kind: "destructive" }]);
    expect(admittedByRule(twice, "read_only")).toEqual([{ name: "get", kind: "read" }]);
  });
});

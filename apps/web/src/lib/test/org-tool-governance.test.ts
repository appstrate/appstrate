// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ReviewItem, ToolCatalogEntry, ToolPolicy } from "../integration-tool-policy";
import {
  availabilityChange,
  definitionDescription,
  filterCounts,
  groupRows,
  nextUndecided,
  orgToolRows,
  paramRows,
  requestedScopes,
  reviewCatalog,
  reviewShortcut,
  toolKind,
  type OrgToolRow,
} from "../org-tool-governance";

const entry = (
  name: string,
  status: ToolCatalogEntry["status"],
  origin: ToolCatalogEntry["origin"] = "listed",
  extra: Partial<ToolCatalogEntry> = {},
): ToolCatalogEntry => ({ name, status, origin, modified: false, ...extra });

const listed = (name: string, fingerprint: string, definition: Record<string, unknown> = {}) => ({
  name,
  fingerprint,
  definition,
});
const approval = (name: string, fingerprint: string, approvedBy: string | null = "u_1") => ({
  tool_name: name,
  fingerprint,
  definition: {},
  approved_by: approvedBy,
  approved_at: "2026-12-01T00:00:00.000Z",
});
const orgBlock = (name: string) => ({
  tool_name: name,
  blocked_by: "u_2",
  blocked_at: "2026-12-02T00:00:00.000Z",
  level: "organization" as const,
});
const policy = (
  part: Partial<Pick<ToolPolicy, "listed" | "approvals" | "blocks">>,
): Pick<ToolPolicy, "listed" | "approvals" | "blocks"> => ({
  listed: [],
  approvals: [],
  blocks: [],
  ...part,
});

describe("toolKind", () => {
  it("files a tool by the server's annotations, and one it says nothing of as destructive", () => {
    expect(toolKind({ annotations: { readOnlyHint: true } })).toBe("read");
    expect(toolKind({ annotations: { readOnlyHint: true, destructiveHint: true } })).toBe(
      "destructive",
    );
    expect(toolKind({ annotations: { readOnlyHint: false } })).toBe("write");
    expect(toolKind({ annotations: { readOnlyHint: false, destructiveHint: false } })).toBe(
      "write",
    );
    expect(toolKind({ annotations: { destructiveHint: true } })).toBe("destructive");
    expect(toolKind({})).toBe("destructive");
    expect(toolKind(null)).toBe("destructive");
    // Only a literal boolean counts: a string is a claim the platform does not read.
    expect(toolKind({ annotations: { readOnlyHint: "true" } })).toBe("destructive");
  });
});

describe("orgToolRows", () => {
  it("judges a listed tool as the platform does: approved definition, declaration, block", () => {
    const rows = orgToolRows({
      catalog: [
        entry("approved", "available", "approved"),
        entry("moved", "pending", "approved", { modified: true }),
        entry("declared", "available", "declared"),
        entry("unknown", "pending"),
        entry("stopped", "available"),
        entry("gone", "missing", "approved"),
      ],
      policy: policy({
        listed: [
          listed("approved", "fp-a", { annotations: { readOnlyHint: true } }),
          listed("moved", "fp-new"),
          listed("declared", "fp-d"),
          listed("unknown", "fp-u"),
          listed("stopped", "fp-s"),
        ],
        approvals: [approval("approved", "fp-a"), approval("moved", "fp-old", null)],
        blocks: [orgBlock("stopped")],
      }),
      open: false,
    });
    const by = Object.fromEntries(rows.map((row) => [row.name, row]));
    expect(by.approved).toMatchObject({ status: "available", kind: "read" });
    expect(by.approved?.approval).toEqual({ by: "u_1", at: "2026-12-01T00:00:00.000Z" });
    expect(by.moved).toMatchObject({ status: "pending", changed: true });
    expect(by.moved?.approval).toEqual({ by: null, at: "2026-12-01T00:00:00.000Z" });
    expect(by.declared).toMatchObject({ status: "available", changed: false });
    expect(by.unknown).toMatchObject({ status: "pending", changed: false });
    expect(by.stopped).toMatchObject({ status: "blocked", block: { by: "u_2" } });
    expect(by.gone?.status).toBe("missing");
  });

  it("opens every listed tool on an open catalog", () => {
    const [row] = orgToolRows({
      catalog: [entry("unknown", "available")],
      policy: policy({ listed: [listed("unknown", "fp")] }),
      open: true,
    });
    expect(row?.status).toBe("available");
  });

  it("reads a space's block as available: only the organization's block is the organization's", () => {
    const rows = orgToolRows({
      catalog: [
        entry("space-blocked", "blocked", "declared", { block_level: "space" }),
        entry("org-blocked", "blocked", "declared", { block_level: "organization" }),
        entry("waiting", "pending", "listed", { modified: true }),
      ],
      policy: null,
      open: false,
    });
    expect(rows.map((row) => [row.name, row.status, row.changed])).toEqual([
      ["space-blocked", "available", false],
      ["org-blocked", "blocked", false],
      ["waiting", "pending", true],
    ]);
  });

  it("takes the draft's scopes and adds the tools only the draft declares", () => {
    const rows = orgToolRows({
      catalog: [
        entry("search", "available", "declared", { policy: { required_scopes: { a: ["x"] } } }),
      ],
      policy: null,
      open: false,
      drafted: new Map([
        ["search", { a: ["y"] }],
        ["new_tool", { a: ["z"] }],
      ]),
    });
    expect(rows.map((row) => [row.name, row.status, row.permissions])).toEqual([
      ["search", "available", { a: ["y"] }],
      ["new_tool", "draft", { a: ["z"] }],
    ]);
    // A draft-only tool is never reviewed nor counted by a filter.
    expect(reviewCatalog(rows)).toEqual([{ name: "search", status: "available" }]);
    expect(filterCounts(rows)).toEqual({ pending: 0, available: 1, blocked: 0, missing: 0 });
  });
});

describe("groupRows", () => {
  it("returns the three groups in order, each keeping the catalog's order", () => {
    const rows = orgToolRows({
      catalog: [entry("b", "available"), entry("a", "available"), entry("c", "available")],
      policy: policy({
        listed: [
          listed("b", "1", { annotations: { readOnlyHint: true } }),
          listed("a", "2", { annotations: { readOnlyHint: true } }),
          listed("c", "3", { annotations: { readOnlyHint: false } }),
        ],
        approvals: [approval("a", "2"), approval("b", "1"), approval("c", "3")],
      }),
      open: false,
    });
    expect(groupRows(rows).map((group) => [group.kind, group.rows.map((row) => row.name)])).toEqual(
      [
        ["read", ["b", "a"]],
        ["write", ["c"]],
        ["destructive", []],
      ],
    );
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
      origin: "declared",
      changed: false,
      kind: "read",
      definition: null,
      approval: null,
      block: null,
    }));
    expect(requestedScopes(rows, { oauth: ["openid", "read"], empty: [] })).toEqual([
      { auth: "oauth", scopes: ["openid", "read", "write"] },
      { auth: "other", scopes: ["x"] },
    ]);
  });
});

describe("availabilityChange", () => {
  it("blocks a tool switched off, lifts the organization's block of one switched on", () => {
    expect(availabilityChange({ status: "available", block: null }, false)).toBe("block");
    expect(availabilityChange({ status: "blocked", block: { by: "u", at: "" } }, true)).toBe(
      "unblock",
    );
    expect(availabilityChange({ status: "available", block: null }, true)).toBeNull();
    expect(availabilityChange({ status: "blocked", block: { by: "u", at: "" } }, false)).toBeNull();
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

// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { IntegrationManifest } from "@appstrate/core/integration";
import type { ToolPolicy } from "../integration-tool-policy";
import {
  definitionDescription,
  orgToolRows,
  paramRows,
  requestedScopes,
  toolRowDeeds,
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
  unblocked_status: organizationStatus === "blocked" ? "available" : organizationStatus,
  admitted_by_auto: false,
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
          // Usable through the connection listing the approved definition; the other one waits.
          tool("split", "pending", { status: "available", origin: "approved", modified: true }),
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
    expect(by.split).toMatchObject({ status: "pending", changed: true });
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

describe("requestedScopes", () => {
  const manifest = {
    auths: {
      oauth: { type: "oauth2", required_scopes: ["openid"] },
      key: { type: "api_key" },
      bare: { type: "oauth2" },
    },
    default_tools: ["read", "send", "wait"],
    tools_policy: {
      read: { required_scopes: { oauth: ["mail.read"] } },
      send: { required_scopes: { oauth: ["mail.send"] } },
      wait: { required_scopes: { oauth: ["mail.wait"] } },
      purge: { required_scopes: { oauth: ["mail.purge"] } },
    },
  } as unknown as IntegrationManifest;

  it("asks for the auth's scopes and the default tools', a blocked one's aside", () => {
    const tools = [
      tool("read", "available"),
      tool("send", "blocked"),
      tool("wait", "pending"),
      tool("purge", "available"),
    ];
    expect(requestedScopes(manifest, { tools })).toEqual([
      { auth: "oauth", scopes: ["mail.read", "mail.wait", "openid"] },
    ]);
  });

  it("counts a tool only the working space blocks", () => {
    const tools = [tool("send", "available", { status: "blocked" })];
    expect(requestedScopes(manifest, { tools })[0]!.scopes).toContain("mail.send");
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

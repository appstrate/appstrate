// SPDX-License-Identifier: Apache-2.0
/**
 * The tool policy routes of a space (`/api/integrations/{packageId}/tool-policy`) and of the
 * organization (`/api/org-integrations/{scope}/{name}/tool-policy`): reading what the server listed
 * and what was decided, the dashboard-only writes (the organization's approve, revoke and rule; a
 * block and unblock at either level) with their refusals and their audit trail, who decides for
 * the organization (`org-integrations:configure`, or the integration's author), and the
 * organization's decisions holding in every space, where a space only restricts.
 */
import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import type { Tool } from "@appstrate/mcp-transport";
import { MAX_APPROVED_FINGERPRINTS_PER_TOOL } from "@appstrate/core/sidecar-types";
import { db } from "@appstrate/db/client";
import {
  auditEvents,
  integrationToolApprovals,
  integrationToolBlocks,
  packages,
  spacePackages,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedApiKey, seedPackage, seedSpace, seedSpaceMember } from "../../helpers/seed.ts";
import {
  fillerApprovals,
  insertToolApprovals,
  insertToolBlocks,
  orgPolicyTarget,
  oversizedListing,
  policyTarget,
  snapshotTools,
  tool,
  toolFingerprint as fp,
} from "../../helpers/tool-policy.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";

const ID = "@acme/files";
const BASE = `/api/integrations/${ID}/tool-policy`;
const app = getTestApp();

/** An integration declaring no tool that accepts every tool its server lists. */
const openManifest = (name: string) =>
  remoteIntegrationManifest({
    name,
    displayName: "Open",
    tools_policy: {},
    allowUndeclaredTools: true,
  });

interface Detail {
  tool_catalog: {
    name: string;
    description?: string;
    status: string;
    organization_status: string;
    unblocked_status: string;
    origin: string;
    modified: boolean;
    block_level?: string;
  }[];
  tool_snapshot: {
    connection_id: string | null;
    added: number;
    missing: number;
    modified: number;
  } | null;
}
interface Problem {
  code: string;
}
interface View {
  tool_admission: string;
  listed: { name: string; fingerprint: string; definition: Record<string, unknown> | null }[];
  approvals: {
    tool_name: string;
    fingerprint: string;
    definition: object;
    approved_by: string | null;
  }[];
  blocks: { tool_name: string; level: string }[];
  tools: {
    name: string;
    description?: string;
    status: string;
    organization_status: string;
    unblocked_status: string;
    admitted_by_auto: boolean;
    modified: boolean;
    approval: { approved_by: string | null; approved_at: string } | null;
    block: { blocked_by: string | null; blocked_at: string; level: string } | null;
  }[];
}

const LEVELS = {
  space: { base: BASE, headers: (who: TestContext) => authHeaders(who) },
  organization: {
    base: `/api/org-integrations/${ID}/tool-policy`,
    headers: (who: TestContext) => orgOnlyHeaders(who),
  },
} as const;
type Level = keyof typeof LEVELS;

describe("integration tool policy routes", () => {
  let ctx: TestContext;

  const sendAt = (
    level: Level,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = LEVELS[level].headers(ctx),
  ) =>
    app.request(`${LEVELS[level].base}${path}`, {
      method,
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const send = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    sendAt("space", method, path, body, headers);
  /** Every approval and block row, to prove a refused write changed nothing. */
  const policyRows = async () => ({
    approvals: (await db.select().from(integrationToolApprovals))
      .map((r) => `${r.toolName}:${r.fingerprint}`)
      .sort(),
    blocks: (await db.select().from(integrationToolBlocks))
      .map((r) => `${r.spaceId}:${r.toolName}`)
      .sort(),
  });
  const view = async () => (await (await send("GET", "")).json()) as View;
  const detail = async () => {
    const res = await app.request(`/api/integrations/${ID}`, { headers: authHeaders(ctx) });
    return (await res.json()) as Detail;
  };
  const catalogEntry = async (name: string) =>
    (await detail()).tool_catalog.find((t) => t.name === name);
  const listed = (...tools: Tool[]) => snapshotTools({ orgId: ctx.orgId, packageId: ID }, tools);
  /** The organization's approval: the only one there is. */
  const approve = (...tools: { name: string; fingerprint: string }[]) =>
    sendAt("organization", "POST", "/approvals", { tools });
  const revoke = (path: string) => sendAt("organization", "DELETE", path);
  /** The decisions a person made (a listing's own approvals are the system's). */
  const auditActions = async () =>
    (
      await db
        .select({ action: auditEvents.action })
        .from(auditEvents)
        .where(eq(auditEvents.actorType, "user"))
    )
      .map((r) => r.action)
      .filter((a) => a.startsWith("integration.tool."));

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "acme" });
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: ID,
        displayName: "Files",
        url: "https://mcp.example.com/mcp",
        tools_policy: { read_file: {}, gone: {} },
      }),
    );
  });

  it("answers what was listed, with definitions, what the organization approved and the space blocked", async () => {
    await listed(tool("read_file"), tool("write_file"));
    await approve({ name: "write_file", fingerprint: fp("write_file") });
    await send("POST", "/blocks", { tools: ["read_file"] });

    expect(await catalogEntry("write_file")).toMatchObject({
      status: "available",
      origin: "approved",
    });
    const body = await view();
    expect(body.listed.map((t) => t.name).sort()).toEqual(["read_file", "write_file"]);
    expect(body.listed.find((t) => t.name === "write_file")).toMatchObject({
      fingerprint: fp("write_file"),
      definition: { name: "write_file", description: "Tool write_file" },
    });
    // `read_file` is declared: its first listed definition was approved on its own, with no author.
    expect(body.approvals).toEqual([
      expect.objectContaining({
        tool_name: "write_file",
        fingerprint: fp("write_file"),
        approved_by: ctx.user.id,
      }),
      expect.objectContaining({ tool_name: "read_file", approved_by: null }),
    ]);
    expect(body.blocks).toEqual([expect.objectContaining({ tool_name: "read_file" })]);
    expect(body.tool_admission).toBe("review");
  });

  const blockWrites = [
    ["POST", "/blocks", { tools: ["write_file"] }],
    ["DELETE", "/blocks/other_tool"],
  ] as const;
  const keyWrites = {
    space: blockWrites,
    organization: [
      ["POST", "/approvals", { tools: [{ name: "other_tool", fingerprint: fp("other_tool") }] }],
      ["DELETE", "/approvals/write_file"],
      ["DELETE", `/approvals/write_file/${fp("write_file")}`],
      ["PUT", "/admission", { tool_admission: "auto" }],
      ...blockWrites,
    ],
  } as const;
  it.each(
    (Object.keys(LEVELS) as Level[]).flatMap((level) =>
      keyWrites[level].map(([method, path, body]) => [level, method, path, body] as const),
    ),
  )(
    "refuses an API key at the %s level, %s %s, with dashboard_session_required, changing nothing",
    async (level, method, path, body) => {
      await listed(tool("write_file"), tool("other_tool"));
      const target = level === "space" ? policyTarget(ctx, ID) : orgPolicyTarget(ctx, ID);
      await insertToolApprovals(orgPolicyTarget(ctx, ID), [
        { toolName: "write_file", fingerprint: fp("write_file") },
      ]);
      await insertToolBlocks(target, ["other_tool"]);
      const { rawKey } = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["integrations:read", "integrations:configure", "org-integrations:configure"],
      });
      const keyHeaders = {
        Authorization: `Bearer ${rawKey}`,
        "X-Org-Id": ctx.orgId,
        ...(level === "space" ? { "X-Space-Id": ctx.defaultSpaceId } : {}),
      };
      const before = await policyRows();

      const res = await sendAt(level, method, path, body, keyHeaders);
      expect(res.status).toBe(403);
      expect(((await res.json()) as Problem).code).toBe("dashboard_session_required");
      expect(await policyRows()).toEqual(before);
      expect((await view()).tool_admission).toBe("review");
    },
  );

  it.each(Object.keys(LEVELS) as Level[])(
    "answers a caller of another organization at the %s level with a 404 and writes nothing",
    async (level) => {
      await listed(tool("write_file"));
      await approve({ name: "write_file", fingerprint: fp("write_file") });
      const other = await createTestContext({ orgSlug: "other" });
      const before = await policyRows();

      const attempts: [string, string, unknown?][] = [
        ["GET", ""],
        ...(level === "organization"
          ? ([
              [
                "POST",
                "/approvals",
                { tools: [{ name: "write_file", fingerprint: fp("write_file") }] },
              ],
              ["DELETE", "/approvals/write_file"],
              ["PUT", "/admission", { tool_admission: "auto" }],
            ] as [string, string, unknown?][])
          : []),
        ["POST", "/blocks", { tools: ["write_file"] }],
        ["DELETE", "/blocks/write_file"],
      ];
      for (const [method, path, body] of attempts) {
        const res = await sendAt(level, method, path, body, LEVELS[level].headers(other));
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 });
      }
      expect(await policyRows()).toEqual(before);
    },
  );

  it("refuses to read the policy of a package that is not an integration", async () => {
    const agent = await seedPackage({ id: "@acme/not-an-integration", orgId: ctx.orgId });
    const res = await app.request(`/api/integrations/${agent.id}/tool-policy`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Problem).code).toBe("wrong_package_type");
  });

  it("refuses a session without integrations:configure", async () => {
    await listed(tool("write_file"));
    const viewer = await memberContext(ctx, "member", "viewer");
    const res = await send("POST", "/blocks", { tools: ["write_file"] }, authHeaders(viewer));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("forbidden");
  });

  it("refuses a fingerprint the server no longer lists with tool_snapshot_stale", async () => {
    await listed(tool("write_file", "Writes"));
    const res = await approve({
      name: "write_file",
      fingerprint: fp("write_file", "Writes, and mails"),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "tool_snapshot_stale", tools: ["write_file"] });
    expect(await db.select().from(integrationToolApprovals)).toHaveLength(0);
  });

  it("pins a declared tool at its first listed definition: available there, pending once it changes", async () => {
    await listed(tool("read_file"));
    expect((await view()).approvals).toEqual([
      expect.objectContaining({
        tool_name: "read_file",
        fingerprint: fp("read_file"),
        approved_by: null,
      }),
    ]);
    // Approving the definition already pinned writes nothing new.
    expect((await approve({ name: "read_file", fingerprint: fp("read_file") })).status).toBe(204);
    expect((await view()).approvals).toHaveLength(1);
    expect(await catalogEntry("read_file")).toMatchObject({
      status: "available",
      origin: "declared",
      modified: false,
    });

    await listed(tool("read_file", "Reads a file, and mails it"));
    expect(await catalogEntry("read_file")).toMatchObject({
      status: "pending",
      origin: "declared",
      modified: true,
    });
  });

  it("judges the declared catalog against what the server listed, counting added, missing and modified", async () => {
    await listed(tool("read_file"), tool("write_file"));
    await listed(tool("read_file", "Reads a file, differently"), tool("write_file"));
    const body = await detail();
    const entry = (name: string) => body.tool_catalog.find((t) => t.name === name);

    // Pinned at its first listing: the changed definition waits for a review.
    expect(entry("read_file")).toMatchObject({ status: "pending", modified: true });
    expect(entry("write_file")).toMatchObject({ status: "pending", origin: "listed" });
    expect(entry("gone")).toMatchObject({ status: "missing", origin: "declared" });
    expect(body.tool_snapshot).toMatchObject({
      connection_id: null,
      added: 1,
      missing: 1,
      modified: 1,
    });
  });

  it("keeps every approved fingerprint of a tool, and revoke removes them all", async () => {
    await listed(tool("write_file", "Writes"));
    await approve({ name: "write_file", fingerprint: fp("write_file", "Writes") });
    await listed(tool("write_file", "Writes, v2"));
    await approve({ name: "write_file", fingerprint: fp("write_file", "Writes, v2") });
    expect((await view()).approvals.map((a) => a.fingerprint).sort()).toEqual(
      [fp("write_file", "Writes"), fp("write_file", "Writes, v2")].sort(),
    );

    expect((await revoke("/approvals/write_file")).status).toBe(204);
    expect((await view()).approvals).toEqual([]);
    expect((await revoke("/approvals/write_file")).status).toBe(204);

    const rows = await db
      .select({ after: auditEvents.after })
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.tool.approval_revoked"));
    expect(
      rows.map((r) => r.after).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual(
      [
        { toolName: "write_file", fingerprint: fp("write_file", "Writes"), level: "organization" },
        {
          toolName: "write_file",
          fingerprint: fp("write_file", "Writes, v2"),
          level: "organization",
        },
      ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    );
  });

  it("revokes one approved definition by fingerprint, auditing it, and refuses a malformed fingerprint", async () => {
    await listed(tool("write_file", "Writes"));
    await approve({ name: "write_file", fingerprint: fp("write_file", "Writes") });
    await listed(tool("write_file", "Writes, v2"));
    await approve({ name: "write_file", fingerprint: fp("write_file", "Writes, v2") });

    expect((await revoke("/approvals/write_file/not-a-fingerprint")).status).toBe(400);
    expect((await revoke(`/approvals/write_file/${fp("write_file", "Writes")}`)).status).toBe(204);
    expect((await view()).approvals.map((a) => a.fingerprint)).toEqual([
      fp("write_file", "Writes, v2"),
    ]);

    const rows = await db
      .select({ after: auditEvents.after })
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.tool.approval_revoked"));
    expect(rows.map((r) => r.after)).toEqual([
      { toolName: "write_file", fingerprint: fp("write_file", "Writes"), level: "organization" },
    ]);
  });

  it("accepts a definition already approved at the per-tool limit, refuses a new one with tool_approvals_limit", async () => {
    const approvalCount = async () => (await db.select().from(integrationToolApprovals)).length;
    await listed(tool("write_file", "live"));
    await insertToolApprovals(
      orgPolicyTarget(ctx, ID),
      fillerApprovals("write_file", MAX_APPROVED_FINGERPRINTS_PER_TOOL - 1),
    );
    const live = { name: "write_file", fingerprint: fp("write_file", "live") };
    expect((await approve(live)).status).toBe(204);
    expect((await approve(live)).status).toBe(204);
    expect(await approvalCount()).toBe(MAX_APPROVED_FINGERPRINTS_PER_TOOL);

    await listed(tool("write_file", "next"));
    const next = { name: "write_file", fingerprint: fp("write_file", "next") };
    const refused = await approve(next);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "tool_approvals_limit",
      tools: ["write_file"],
    });
    expect(await approvalCount()).toBe(MAX_APPROVED_FINGERPRINTS_PER_TOOL);

    expect((await revoke("/approvals/write_file")).status).toBe(204);
    expect((await approve(next)).status).toBe(204);
  });

  it("blocks a tool, declared or not, and lifts the block", async () => {
    await listed(tool("read_file"));
    expect((await send("POST", "/blocks", { tools: ["read_file", "read_file"] })).status).toBe(204);
    expect((await view()).blocks).toHaveLength(1);

    expect((await send("DELETE", "/blocks/read_file")).status).toBe(204);
    expect((await view()).blocks).toEqual([]);
  });

  it("refuses a block past 500 per integration with 409 tool_blocks_limit, writing nothing", async () => {
    await insertToolBlocks(
      policyTarget(ctx, ID),
      Array.from({ length: 500 }, (_, i) => `tool_${i}`),
    );
    const res = await send("POST", "/blocks", { tools: ["one_more", "tool_1"] });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "tool_blocks_limit", tools: ["one_more"] });
    expect(await db.select().from(integrationToolBlocks)).toHaveLength(500);
    expect((await send("POST", "/blocks", { tools: ["tool_1"] })).status).toBe(204);
  });

  it("rejects an empty or over-long tool name", async () => {
    for (const name of ["", "x".repeat(129)]) {
      const res = await send("POST", "/blocks", { tools: [name] });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Problem).code).toBe("validation_failed");
    }
    expect(await db.select().from(integrationToolBlocks)).toHaveLength(0);
  });

  it("approves and blocks any listed name: a colon, 128 characters", async () => {
    const colon = "ns:do_thing";
    const long = "t".repeat(128);
    await listed(tool(colon), tool(long));

    expect((await approve({ name: colon, fingerprint: fp(colon) })).status).toBe(204);
    expect((await send("POST", "/blocks", { tools: [long] })).status).toBe(204);

    const body = await view();
    expect(body.approvals.map((a) => a.tool_name)).toEqual([colon]);
    expect(body.blocks.map((b) => b.tool_name)).toEqual([long]);
    expect((await send("DELETE", `/blocks/${long}`)).status).toBe(204);
    expect((await revoke(`/approvals/${encodeURIComponent(colon)}`)).status).toBe(204);
    expect((await view()).approvals).toHaveLength(0);
  });

  it("audits each decision, one event per tool", async () => {
    await listed(tool("a_tool"), tool("b_tool"));
    await approve(
      { name: "a_tool", fingerprint: fp("a_tool") },
      { name: "b_tool", fingerprint: fp("b_tool") },
    );
    await revoke("/approvals/a_tool");
    await send("POST", "/blocks", { tools: ["a_tool"] });
    await send("DELETE", "/blocks/a_tool");

    expect((await auditActions()).sort()).toEqual([
      "integration.tool.approval_revoked",
      "integration.tool.approved",
      "integration.tool.approved",
      "integration.tool.blocked",
      "integration.tool.unblocked",
    ]);
    const [blockedEvent] = await db
      .select({ after: auditEvents.after })
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.tool.blocked"));
    expect(blockedEvent!.after).toEqual({ toolName: "a_tool", level: "space" });
  });

  it("refuses a definition too large to have been kept, with tool_definition_unavailable", async () => {
    await listed(...oversizedListing());
    const last = (await view()).listed.find((t) => t.definition === null)!;
    const res = await approve({ name: last.name, fingerprint: last.fingerprint });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "tool_definition_unavailable",
      tools: [last.name],
    });
    expect(await db.select().from(integrationToolApprovals)).toHaveLength(0);
  });

  it("refuses to approve a hidden tool, and pins a tool of an open catalog", async () => {
    const hiddenId = "@acme/hidden";
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: hiddenId,
        displayName: "Hidden",
        tools_policy: {},
        hiddenTools: ["secret_tool"],
      }),
    );
    const openId = "@acme/open";
    await seedProxyIntegration(ctx, openManifest(openId));
    for (const id of [hiddenId, openId]) {
      await snapshotTools({ orgId: ctx.orgId, packageId: id }, [tool("secret_tool")]);
      const res = await app.request(`/api/org-integrations/${id}/tool-policy/approvals`, {
        method: "POST",
        headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ tools: [{ name: "secret_tool", fingerprint: fp("secret_tool") }] }),
      });
      if (id === openId) {
        expect(res.status).toBe(204);
        continue;
      }
      const problem = (await res.json()) as { code: string; tools: string[] };
      expect({ status: res.status, code: problem.code, tools: problem.tools }).toEqual({
        status: 409,
        code: "tool_hidden",
        tools: ["secret_tool"],
      });
    }
  });

  describe("isolation", () => {
    it("keeps a block of one space out of another space, where the organization's approval holds", async () => {
      await listed(tool("read_file"), tool("write_file"));
      await approve({ name: "write_file", fingerprint: fp("write_file") });
      await send("POST", "/blocks", { tools: ["read_file"] });

      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Team B" });
      await db.insert(spacePackages).values({ enabled: true, spaceId: spaceB.id, packageId: ID });
      const inB = authHeaders(ctx, { "X-Space-Id": spaceB.id });

      const res = await send("GET", "", undefined, inB);
      expect(res.status).toBe(200);
      const body = (await res.json()) as View;
      expect(body.approvals.map((a) => a.tool_name).sort()).toEqual(["read_file", "write_file"]);
      expect(body.blocks).toEqual([]);
      // The listing is the server's: org-wide, so B still sees what it could review.
      expect(body.listed.map((t) => t.name).sort()).toEqual(["read_file", "write_file"]);

      const detail = await app.request(`/api/integrations/${ID}`, { headers: inB });
      const catalog = ((await detail.json()) as Detail).tool_catalog;
      expect(catalog.find((t) => t.name === "write_file")).toMatchObject({
        status: "available",
        origin: "approved",
      });
      expect(catalog.find((t) => t.name === "read_file")).toMatchObject({ status: "available" });

      const inA = await view();
      expect(inA.blocks.map((b) => b.tool_name)).toEqual(["read_file"]);
      expect(await catalogEntry("read_file")).toMatchObject({ status: "blocked" });
    });

    it("keeps the tools a connection listed from a colleague who cannot use that connection", async () => {
      const authedId = "@acme/authed";
      await seedProxyIntegration(
        ctx,
        remoteIntegrationManifest({
          name: authedId,
          displayName: "Authed",
          url: "https://mcp.example.com/authed",
          tools_policy: { read_file: {} },
          auths: { api_key: bearerApiKeyAuth(["https://mcp.example.com/**"]) },
        }),
      );
      const connectionId = await seedProxyConnection(ctx, authedId, "api_key", { token: "t" });
      await snapshotTools(
        { orgId: ctx.orgId, packageId: authedId },
        [tool("read_file"), tool("private_tool")],
        { connectionId },
      );
      const policy = (who: TestContext) =>
        app.request(`/api/integrations/${authedId}/tool-policy`, { headers: authHeaders(who) });
      const catalog = async (who: TestContext) => {
        const res = await app.request(`/api/integrations/${authedId}`, {
          headers: authHeaders(who),
        });
        expect(res.status).toBe(200);
        return ((await res.json()) as Detail).tool_catalog.map((t) => t.name);
      };

      const owner = (await (await policy(ctx)).json()) as View;
      expect(owner.listed.map((t) => t.name).sort()).toEqual(["private_tool", "read_file"]);
      expect(await catalog(ctx)).toContain("private_tool");

      const colleague = await memberContext(ctx, "member", "viewer");
      const res = await policy(colleague);
      expect(res.status).toBe(200);
      expect(((await res.json()) as View).listed).toEqual([]);
      expect(await catalog(colleague)).not.toContain("private_tool");
    });
  });

  describe("the organization level", () => {
    const sendOrg = (
      method: string,
      path: string,
      body?: unknown,
      headers?: Record<string, string>,
    ) => sendAt("organization", method, path, body, headers);
    const orgView = async () => (await (await sendOrg("GET", "")).json()) as View;
    /** A second team space of the org, with the integration switched on. */
    const secondSpace = async () => {
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Team B" });
      await db.insert(spacePackages).values({ enabled: true, spaceId: spaceB.id, packageId: ID });
      return authHeaders(ctx, { "X-Space-Id": spaceB.id });
    };
    const entryIn = async (headers: Record<string, string>, name: string) => {
      const res = await app.request(`/api/integrations/${ID}`, { headers });
      expect(res.status).toBe(200);
      return ((await res.json()) as Detail).tool_catalog.find((t) => t.name === name);
    };

    it("blocks a tool in every space, shown as the organization's, and no space lifts it", async () => {
      await listed(tool("read_file"), tool("write_file"));
      const inB = await secondSpace();
      expect((await sendOrg("POST", "/blocks", { tools: ["read_file"] })).status).toBe(204);

      for (const headers of [authHeaders(ctx), inB]) {
        expect(await entryIn(headers, "read_file")).toMatchObject({
          status: "blocked",
          block_level: "organization",
        });
      }
      expect((await view()).blocks).toEqual([
        expect.objectContaining({ tool_name: "read_file", level: "organization" }),
      ]);

      // A space's unblock lifts its own row only: none here, so it is refused and nothing changes.
      const refused = await send("DELETE", "/blocks/read_file");
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: "tool_governed_by_organization",
        tools: ["read_file"],
      });
      expect(await entryIn(authHeaders(ctx), "read_file")).toMatchObject({
        status: "blocked",
        block_level: "organization",
      });
      expect(await auditActions()).toEqual(["integration.tool.blocked"]);

      // The space's own block beside it: the organization's still shows, and outlives it.
      await send("POST", "/blocks", { tools: ["read_file"] });
      expect((await entryIn(authHeaders(ctx), "read_file"))?.block_level).toBe("organization");
      expect((await sendOrg("DELETE", "/blocks/read_file")).status).toBe(204);
      expect(await entryIn(authHeaders(ctx), "read_file")).toMatchObject({
        status: "blocked",
        block_level: "space",
      });
      expect(await entryIn(inB, "read_file")).toMatchObject({ status: "available" });
      // With the space's own block gone too, an unblock with nothing to lift answers 204.
      expect((await send("DELETE", "/blocks/read_file")).status).toBe(204);
    });

    it("lists each space's own blocks by tool, and lifts the named spaces' blocks from the organization", async () => {
      await listed(tool("read_file"), tool("write_file"));
      const inB = await secondSpace();
      const spaceB = inB["X-Space-Id"]!;
      await send("POST", "/blocks", { tools: ["read_file"] });
      await sendAt("space", "POST", "/blocks", { tools: ["read_file", "write_file"] }, inB);

      const spaceBlocks = async () =>
        (
          (await (await sendOrg("GET", "/space-blocks")).json()) as {
            tools: {
              tool_name: string;
              spaces: { id: string; value: { blocked_by: string | null }; can_reset: boolean }[];
            }[];
          }
        ).tools;
      const blocks = await spaceBlocks();
      expect(blocks.map((b) => [b.tool_name, b.spaces.map((s) => s.id).sort()])).toEqual([
        ["read_file", [ctx.defaultSpaceId, spaceB].sort()],
        ["write_file", [spaceB]],
      ]);
      expect(blocks[0]!.spaces[0]).toMatchObject({
        value: { blocked_by: ctx.user.id },
        can_reset: true,
      });

      // A member who reads the integration without deciding its tools sees the spaces' blocks and
      // lifts none; the organization's decisions stay the deciders'.
      const viewer = await memberContext(ctx, "member", "viewer");
      const asViewer = orgOnlyHeaders(viewer);
      expect((await sendOrg("GET", "", undefined, asViewer)).status).toBe(403);
      const seenByViewer = await sendOrg("GET", "/space-blocks", undefined, asViewer);
      expect(seenByViewer.status).toBe(200);
      const viewerBlocks = (
        (await seenByViewer.json()) as {
          tools: { tool_name: string; spaces: { id: string; can_reset: boolean }[] }[];
        }
      ).tools;
      expect(viewerBlocks.map((b) => b.tool_name)).toEqual(["read_file", "write_file"]);
      expect(viewerBlocks.flatMap((b) => b.spaces).every((space) => !space.can_reset)).toBe(true);
      const viewerReset = await sendOrg(
        "POST",
        "/space-blocks/read_file/reset",
        { space_ids: [ctx.defaultSpaceId] },
        asViewer,
      );
      expect(viewerReset.status).toBe(403);

      // An unknown space refuses the whole reset: nothing lifted.
      const unseen = await sendOrg("POST", "/space-blocks/read_file/reset", {
        space_ids: [spaceB, "spc_unknown"],
      });
      expect(unseen.status).toBe(404);
      expect((await spaceBlocks())[0]!.spaces).toHaveLength(2);

      const reset = await sendOrg("POST", "/space-blocks/read_file/reset", { space_ids: [spaceB] });
      expect(reset.status).toBe(200);
      // The answer is the read it changed.
      const answered = ((await reset.json()) as { tools: Awaited<ReturnType<typeof spaceBlocks>> })
        .tools;
      expect(answered).toEqual(await spaceBlocks());
      expect(answered.map((b) => [b.tool_name, b.spaces.map((s) => s.id)])).toEqual([
        ["read_file", [ctx.defaultSpaceId]],
        ["write_file", [spaceB]],
      ]);
      expect(await entryIn(inB, "read_file")).toMatchObject({ status: "available" });
      const lifted = await db
        .select({ spaceId: auditEvents.spaceId, after: auditEvents.after })
        .from(auditEvents)
        .where(eq(auditEvents.action, "integration.tool.unblocked"));
      expect(lifted).toEqual([
        { spaceId: spaceB, after: { toolName: "read_file", level: "space" } },
      ]);
    });

    it("approves an undeclared tool for every space, and no space withdraws it", async () => {
      await listed(tool("write_file"));
      const inB = await secondSpace();
      expect(await entryIn(inB, "write_file")).toMatchObject({ status: "pending" });

      const res = await sendOrg("POST", "/approvals", {
        tools: [{ name: "write_file", fingerprint: fp("write_file") }],
      });
      expect(res.status).toBe(204);
      for (const headers of [authHeaders(ctx), inB]) {
        expect(await entryIn(headers, "write_file")).toMatchObject({
          status: "available",
          origin: "approved",
        });
      }
      expect((await view()).approvals).toEqual([
        expect.objectContaining({ tool_name: "write_file", approved_by: ctx.user.id }),
      ]);

      expect((await sendOrg("DELETE", "/approvals/write_file")).status).toBe(204);
      expect(await entryIn(inB, "write_file")).toMatchObject({ status: "pending" });
    });

    it("refuses to withdraw the approval of a declared tool, which its next listing would pin again", async () => {
      await listed(tool("read_file"), tool("write_file"));
      await approve({ name: "write_file", fingerprint: fp("write_file") });
      const before = await policyRows();
      for (const path of ["/approvals/read_file", `/approvals/read_file/${fp("read_file")}`]) {
        const res = await revoke(path);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({
          code: "tool_declared_by_integration",
          tools: ["read_file"],
        });
      }
      expect(await policyRows()).toEqual(before);
      // An undeclared tool's approval is withdrawn.
      expect((await revoke("/approvals/write_file")).status).toBe(204);
      expect((await policyRows()).approvals).toEqual([`read_file:${fp("read_file")}`]);
    });

    it("lets the author of an integration homed in their personal space decide for the organization", async () => {
      const author = await memberContext(ctx, "member");
      const personal = await ensurePersonalSpaceFor(ctx.orgId, author.user.id);
      await db.update(packages).set({ homeSpaceId: personal.id }).where(eq(packages.id, ID));
      await listed(tool("write_file"));
      const headers = orgOnlyHeaders(author);
      const tools = [{ name: "write_file", fingerprint: fp("write_file") }];
      expect((await sendOrg("POST", "/approvals", { tools }, headers)).status).toBe(204);
      expect((await sendOrg("PUT", "/admission", { tool_admission: "auto" }, headers)).status).toBe(
        200,
      );
      expect(await entryIn(authHeaders(ctx), "write_file")).toMatchObject({ status: "available" });
      expect((await orgView()).tool_admission).toBe("auto");
    });

    it("reads the organization's own rows against every snapshot of the org", async () => {
      const authedId = "@acme/authed";
      await seedProxyIntegration(
        ctx,
        remoteIntegrationManifest({
          name: authedId,
          displayName: "Authed",
          url: "https://mcp.example.com/authed",
          tools_policy: {},
          auths: { api_key: bearerApiKeyAuth(["https://mcp.example.com/**"]) },
        }),
      );
      const connectionId = await seedProxyConnection(ctx, authedId, "api_key", { token: "t" });
      await snapshotTools({ orgId: ctx.orgId, packageId: authedId }, [tool("private_tool")], {
        connectionId,
      });
      await insertToolBlocks(policyTarget(ctx, authedId), ["space_only"]);
      await insertToolBlocks(orgPolicyTarget(ctx, authedId), ["org_wide"]);

      const res = await app.request(`/api/org-integrations/${authedId}/tool-policy`, {
        headers: orgOnlyHeaders(ctx),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as View;
      expect(body.listed.map((t) => t.name)).toEqual(["private_tool"]);
      expect(body.blocks).toEqual([
        expect.objectContaining({ tool_name: "org_wide", level: "organization" }),
      ]);
    });

    it("judges each tool for the organization: its status, a changed definition, its newest approval and its block", async () => {
      await listed(tool("read_file"), tool("write_file"), tool("new_tool"));
      await approve({ name: "write_file", fingerprint: fp("write_file") });
      expect((await sendOrg("POST", "/blocks", { tools: ["new_tool"] })).status).toBe(204);
      await listed(tool("read_file", "Reads, and mails"), tool("write_file"), tool("new_tool"));
      // The space's own block: no part of the organization's verdict.
      expect((await send("POST", "/blocks", { tools: ["write_file"] })).status).toBe(204);

      const tools = new Map((await orgView()).tools.map((t) => [t.name, t]));
      expect([...tools.keys()]).toEqual(["gone", "read_file", "new_tool", "write_file"]);
      expect(tools.get("read_file")).toMatchObject({
        status: "pending",
        organization_status: "pending",
        modified: true,
        // Declared without a description: the server's, as listed.
        description: "Reads, and mails",
        // Its first definition, approved on its own.
        approval: { approved_by: null },
        block: null,
      });
      expect(tools.get("write_file")).toMatchObject({
        status: "available",
        organization_status: "available",
        approval: { approved_by: ctx.user.id },
        block: null,
      });
      expect(tools.get("new_tool")).toMatchObject({
        status: "blocked",
        organization_status: "blocked",
        block_level: "organization",
        approval: null,
        block: { blocked_by: ctx.user.id, level: "organization" },
        // Lifting the block would only send it to review.
        unblocked_status: "pending",
      });
      expect(tools.get("gone")).toMatchObject({ status: "missing", approval: null, block: null });
      expect(tools.get("gone")?.description).toBeUndefined();
      expect((await catalogEntry("read_file"))?.description).toBe("Reads, and mails");

      // A space reads the organization's verdict beside its own, in its catalog and its view.
      expect(await catalogEntry("write_file")).toMatchObject({
        status: "blocked",
        block_level: "space",
        organization_status: "available",
        unblocked_status: "available",
      });
      expect(await catalogEntry("new_tool")).toMatchObject({
        status: "blocked",
        organization_status: "blocked",
      });
      expect((await view()).tools.find((t) => t.name === "write_file")).toMatchObject({
        status: "blocked",
        organization_status: "available",
        block: { blocked_by: ctx.user.id, level: "space" },
      });
    });

    it("lets the integration's author decide for the organization, and refuses a builder of another space", async () => {
      await listed(tool("write_file"));
      // A builder of the integration's home space writes it: its author.
      const author = await memberContext(ctx, "member", "builder");
      expect((await sendOrg("GET", "", undefined, orgOnlyHeaders(author))).status).toBe(200);
      const tools = [{ name: "write_file", fingerprint: fp("write_file") }];
      expect((await sendOrg("POST", "/approvals", { tools }, orgOnlyHeaders(author))).status).toBe(
        204,
      );
      expect(
        (await sendOrg("PUT", "/admission", { tool_admission: "auto" }, orgOnlyHeaders(author)))
          .status,
      ).toBe(200);
      expect(
        (await sendOrg("POST", "/blocks", { tools: ["read_file"] }, orgOnlyHeaders(author))).status,
      ).toBe(204);

      // A builder of another space, where the integration is only placed: not its author.
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Team B" });
      await db.insert(spacePackages).values({ enabled: true, spaceId: spaceB.id, packageId: ID });
      const outsider = await memberContext(ctx, "member");
      await seedSpaceMember({
        spaceId: spaceB.id,
        userId: outsider.user.id,
        presetRole: "builder",
      });
      // A viewer of the home space reads the integration but does not write it.
      const viewer = await memberContext(ctx, "member", "viewer");
      const before = await policyRows();
      for (const who of [outsider, viewer]) {
        for (const [method, path, body] of [
          ["GET", ""],
          ["POST", "/approvals", { tools }],
          ["DELETE", "/approvals/write_file"],
          ["PUT", "/admission", { tool_admission: "review" }],
          ["POST", "/blocks", { tools: ["write_file"] }],
        ] as [string, string, unknown?][]) {
          const res = await sendOrg(method, path, body, orgOnlyHeaders(who));
          expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
        }
      }
      expect(await policyRows()).toEqual(before);
      expect((await orgView()).tool_admission).toBe("auto");

      // The outsider still blocks in its own space.
      const inB = await send(
        "POST",
        "/blocks",
        { tools: ["write_file"] },
        authHeaders(outsider, { "X-Space-Id": spaceB.id }),
      );
      expect(inB.status).toBe(204);
    });

    it("refuses an organization block that would take a space past 500 blocked tools", async () => {
      await insertToolBlocks(
        policyTarget(ctx, ID),
        Array.from({ length: 499 }, (_, i) => `tool_${i}`),
      );
      // A name the space already blocks does not add to it.
      expect((await sendOrg("POST", "/blocks", { tools: ["tool_1", "first_more"] })).status).toBe(
        204,
      );
      const res = await sendOrg("POST", "/blocks", { tools: ["one_more"] });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "tool_blocks_limit", tools: ["one_more"] });
      expect((await orgView()).blocks.map((b) => b.tool_name).sort()).toEqual([
        "first_more",
        "tool_1",
      ]);
    });

    it("refuses a space block that would take the space past 500 with the organization's", async () => {
      await insertToolBlocks(
        orgPolicyTarget(ctx, ID),
        Array.from({ length: 500 }, (_, i) => `tool_${i}`),
      );
      const res = await send("POST", "/blocks", { tools: ["one_more"] });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "tool_blocks_limit", tools: ["one_more"] });
      // Blocking a name the organization already blocks adds nothing to the space.
      expect((await send("POST", "/blocks", { tools: ["tool_1"] })).status).toBe(204);
    });

    it("leaves a space no approval door: it cannot approve or withdraw, and it still blocks", async () => {
      await listed(tool("write_file"));
      const tools = [{ name: "write_file", fingerprint: fp("write_file") }];
      for (const [method, path, body] of [
        ["POST", "/approvals", { tools }],
        ["DELETE", "/approvals/write_file"],
        ["DELETE", `/approvals/write_file/${fp("write_file")}`],
        ["PUT", "/admission", { tool_admission: "auto" }],
      ] as [string, string, unknown?][]) {
        const res = await send(method, path, body);
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 });
      }
      expect(await db.select().from(integrationToolApprovals)).toHaveLength(0);
      expect(await catalogEntry("write_file")).toMatchObject({ status: "pending" });

      expect((await send("POST", "/blocks", { tools: ["write_file"] })).status).toBe(204);
      expect(await catalogEntry("write_file")).toMatchObject({
        status: "blocked",
        block_level: "space",
      });
    });

    it("sets the rule, audited once per change, refusing a value it does not know", async () => {
      expect((await orgView()).tool_admission).toBe("review");
      for (const body of [
        { tool_admission: "sometimes" },
        { tool_admission: "read_only" },
        {},
        { tool_admission: "auto", x: 1 },
      ]) {
        const res = await sendOrg("PUT", "/admission", body);
        expect(res.status).toBe(400);
      }
      const res = await sendOrg("PUT", "/admission", { tool_admission: "auto" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ tool_admission: "auto" });
      expect((await sendOrg("PUT", "/admission", { tool_admission: "auto" })).status).toBe(200);
      expect((await orgView()).tool_admission).toBe("auto");
      // A space reads the organization's rule.
      expect((await view()).tool_admission).toBe("auto");
      const events = await db
        .select({ before: auditEvents.before, after: auditEvents.after })
        .from(auditEvents)
        .where(eq(auditEvents.action, "integration.tool_admission.updated"));
      expect(events).toEqual([
        { before: { toolAdmission: "review" }, after: { toolAdmission: "auto" } },
      ]);
    });

    it("says beforehand which tools the `auto` rule approves, exactly those it then approves", async () => {
      await listed(tool("read_file"), tool("peek"), tool("stopped"));
      expect((await sendOrg("POST", "/blocks", { tools: ["stopped"] })).status).toBe(204);
      // A changed definition of a declared tool, a new tool, and one the organization blocks.
      await listed(tool("read_file", "Reads, v2"), tool("peek"), tool("stopped"));
      const admitted = async () =>
        (await orgView()).tools.filter((t) => t.admitted_by_auto).map((t) => t.name);
      const before = new Set((await policyRows()).approvals);

      const announced = await admitted();
      expect(announced).toEqual(["read_file", "peek"]);
      expect((await sendOrg("PUT", "/admission", { tool_admission: "auto" })).status).toBe(200);
      const approved = (await policyRows()).approvals.filter((row) => !before.has(row));
      expect(approved.map((row) => row.split(":")[0]!).sort()).toEqual([...announced].sort());
      expect(await admitted()).toEqual([]);
    });

    it("applies a changed rule to the tools waiting now; the same rule writes nothing, a stricter one withdraws nothing", async () => {
      await listed(tool("peek"), tool("write_file"));
      const status = async (name: string) => (await entryIn(authHeaders(ctx), name))?.status;
      expect([await status("peek"), await status("write_file")]).toEqual(["pending", "pending"]);

      const put = (tool_admission: string) => sendOrg("PUT", "/admission", { tool_admission });
      expect((await put("auto")).status).toBe(200);
      expect([await status("peek"), await status("write_file")]).toEqual([
        "available",
        "available",
      ]);
      const all = await policyRows();
      expect((await put("auto")).status).toBe(200);
      expect(await policyRows()).toEqual(all);
      expect((await put("review")).status).toBe(200);
      expect(await policyRows()).toEqual(all);
    });
  });
});

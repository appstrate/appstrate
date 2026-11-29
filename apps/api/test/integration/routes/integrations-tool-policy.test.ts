// SPDX-License-Identifier: Apache-2.0
/**
 * The tool policy routes of a space (`/api/integrations/{packageId}/tool-policy`) and of the
 * organization (`/api/org-integrations/{scope}/{name}/tool-policy`): reading what the server listed
 * and what was decided, the dashboard-only writes (approve, revoke, block, unblock) with their
 * refusals and their audit trail, and the organization's decisions holding in every space.
 */
import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { MAX_APPROVED_FINGERPRINTS_PER_TOOL } from "@appstrate/core/sidecar-types";
import { db } from "@appstrate/db/client";
import {
  auditEvents,
  integrationToolApprovals,
  integrationToolBlocks,
  spacePackages,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedApiKey, seedPackage, seedSpace } from "../../helpers/seed.ts";
import {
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

const ID = "@acme/files";
const BASE = `/api/integrations/${ID}/tool-policy`;
const app = getTestApp();

interface Detail {
  tool_catalog: {
    name: string;
    status: string;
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
  listed: { name: string; fingerprint: string; definition: Record<string, unknown> | null }[];
  approvals: { tool_name: string; fingerprint: string; definition: object; level: string }[];
  blocks: { tool_name: string; level: string }[];
}

describe("integration tool policy routes", () => {
  let ctx: TestContext;

  const send = (method: string, path: string, body?: unknown, headers = authHeaders(ctx)) =>
    app.request(`${BASE}${path}`, {
      method,
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const view = async () => (await (await send("GET", "")).json()) as View;
  const detail = async () => {
    const res = await app.request(`/api/integrations/${ID}`, { headers: authHeaders(ctx) });
    return (await res.json()) as Detail;
  };
  const catalogEntry = async (name: string) =>
    (await detail()).tool_catalog.find((t) => t.name === name);
  const listed = (...tools: Tool[]) => snapshotTools({ orgId: ctx.orgId, packageId: ID }, tools);
  const approve = (...tools: { name: string; fingerprint: string }[]) =>
    send("POST", "/approvals", { tools });
  const auditActions = async () =>
    (await db.select({ action: auditEvents.action }).from(auditEvents))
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

  it("answers what was listed, with definitions, and what the space decided", async () => {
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
    expect(body.approvals).toEqual([
      expect.objectContaining({ tool_name: "write_file", fingerprint: fp("write_file") }),
    ]);
    expect(body.blocks).toEqual([expect.objectContaining({ tool_name: "read_file" })]);
  });

  it("refuses all four writes to an API key with dashboard_session_required, changing nothing", async () => {
    await listed(tool("write_file"), tool("other_tool"));
    await approve({ name: "write_file", fingerprint: fp("write_file") });
    await send("POST", "/blocks", { tools: ["other_tool"] });
    const { rawKey } = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:read", "integrations:configure"],
    });
    const keyHeaders = {
      Authorization: `Bearer ${rawKey}`,
      "X-Org-Id": ctx.orgId,
      "X-Space-Id": ctx.defaultSpaceId,
    };
    const writes: [string, string, string, unknown?][] = [
      [
        "POST approvals",
        "POST",
        "/approvals",
        { tools: [{ name: "other_tool", fingerprint: fp("other_tool") }] },
      ],
      ["DELETE approvals/:toolName", "DELETE", "/approvals/write_file"],
      ["POST blocks", "POST", "/blocks", { tools: ["write_file"] }],
      ["DELETE blocks/:toolName", "DELETE", "/blocks/other_tool"],
    ];
    for (const [label, method, path, body] of writes) {
      const res = await send(method, path, body, keyHeaders);
      expect({ label, status: res.status, code: ((await res.json()) as Problem).code }).toEqual({
        label,
        status: 403,
        code: "dashboard_session_required",
      });
    }
    const after = await view();
    expect(after.approvals.map((a) => a.tool_name)).toEqual(["write_file"]);
    expect(after.blocks.map((b) => b.tool_name)).toEqual(["other_tool"]);
  });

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

  it("pins a declared tool: it stays available at that definition, pending once it changes", async () => {
    await listed(tool("read_file"));
    expect((await approve({ name: "read_file", fingerprint: fp("read_file") })).status).toBe(204);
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

    expect(entry("read_file")).toMatchObject({ status: "available", modified: true });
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

    expect((await send("DELETE", "/approvals/write_file")).status).toBe(204);
    expect((await view()).approvals).toEqual([]);
    expect((await send("DELETE", "/approvals/write_file")).status).toBe(204);

    const rows = await db
      .select({ after: auditEvents.after })
      .from(auditEvents)
      .where(eq(auditEvents.action, "integration.tool.approval_revoked"));
    expect(
      rows.map((r) => r.after).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual(
      [
        { toolName: "write_file", fingerprint: fp("write_file", "Writes"), level: "space" },
        { toolName: "write_file", fingerprint: fp("write_file", "Writes, v2"), level: "space" },
      ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    );
  });

  const holdFingerprints = (count: number) =>
    insertToolApprovals(
      policyTarget(ctx, ID),
      Array.from({ length: count }, (_, i) => ({
        toolName: "write_file",
        fingerprint: i.toString(16).padStart(64, "0"),
      })),
    );

  it("refuses one definition past the limit of one tool with tool_approvals_limit", async () => {
    await listed(tool("write_file", "live"));
    await holdFingerprints(MAX_APPROVED_FINGERPRINTS_PER_TOOL);
    expect(await db.select().from(integrationToolApprovals)).toHaveLength(
      MAX_APPROVED_FINGERPRINTS_PER_TOOL,
    );

    const refused = await approve({ name: "write_file", fingerprint: fp("write_file", "live") });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "tool_approvals_limit",
      tools: ["write_file"],
    });
    expect(await db.select().from(integrationToolApprovals)).toHaveLength(
      MAX_APPROVED_FINGERPRINTS_PER_TOOL,
    );

    expect((await send("DELETE", "/approvals/write_file")).status).toBe(204);
    expect(
      (await approve({ name: "write_file", fingerprint: fp("write_file", "live") })).status,
    ).toBe(204);
  });

  it("still accepts, at the limit, a definition already among the approved ones", async () => {
    await listed(tool("write_file", "live"));
    await holdFingerprints(MAX_APPROVED_FINGERPRINTS_PER_TOOL - 1);
    expect(
      (await approve({ name: "write_file", fingerprint: fp("write_file", "live") })).status,
    ).toBe(204);
    expect(await db.select().from(integrationToolApprovals)).toHaveLength(
      MAX_APPROVED_FINGERPRINTS_PER_TOOL,
    );

    expect(
      (await approve({ name: "write_file", fingerprint: fp("write_file", "live") })).status,
    ).toBe(204);
    expect(await db.select().from(integrationToolApprovals)).toHaveLength(
      MAX_APPROVED_FINGERPRINTS_PER_TOOL,
    );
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
    expect((await send("DELETE", `/approvals/${encodeURIComponent(colon)}`)).status).toBe(204);
    expect((await view()).approvals).toHaveLength(0);
  });

  it("audits each decision, one event per tool", async () => {
    await listed(tool("a_tool"), tool("b_tool"));
    await approve(
      { name: "a_tool", fingerprint: fp("a_tool") },
      { name: "b_tool", fingerprint: fp("b_tool") },
    );
    await send("DELETE", "/approvals/a_tool");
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
    await seedProxyIntegration(ctx, {
      ...remoteIntegrationManifest({ name: hiddenId, displayName: "Hidden", tools_policy: {} }),
      hidden_tools: ["secret_tool"],
    } as never);
    const openId = "@acme/open";
    await seedProxyIntegration(ctx, {
      ...remoteIntegrationManifest({ name: openId, displayName: "Open", tools_policy: {} }),
      allow_undeclared_tools: true,
    } as never);
    for (const id of [hiddenId, openId]) {
      await snapshotTools({ orgId: ctx.orgId, packageId: id }, [tool("secret_tool")]);
      const res = await app.request(`/api/integrations/${id}/tool-policy/approvals`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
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
    it("keeps an approval and a block of one space out of another space of the org", async () => {
      await listed(tool("read_file"), tool("write_file"));
      await approve({ name: "write_file", fingerprint: fp("write_file") });
      await send("POST", "/blocks", { tools: ["read_file"] });

      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Team B" });
      await db.insert(spacePackages).values({ enabled: true, spaceId: spaceB.id, packageId: ID });
      const inB = authHeaders(ctx, { "X-Space-Id": spaceB.id });

      const res = await send("GET", "", undefined, inB);
      expect(res.status).toBe(200);
      const body = (await res.json()) as View;
      expect(body.approvals).toEqual([]);
      expect(body.blocks).toEqual([]);
      // The listing is the server's: org-wide, so B still sees what it could review.
      expect(body.listed.map((t) => t.name).sort()).toEqual(["read_file", "write_file"]);

      const detail = await app.request(`/api/integrations/${ID}`, { headers: inB });
      const catalog = ((await detail.json()) as Detail).tool_catalog;
      expect(catalog.find((t) => t.name === "write_file")).toMatchObject({
        status: "pending",
        origin: "listed",
      });
      expect(catalog.find((t) => t.name === "read_file")).toMatchObject({ status: "available" });

      const inA = await view();
      expect(inA.approvals.map((a) => a.tool_name)).toEqual(["write_file"]);
      expect(inA.blocks.map((b) => b.tool_name)).toEqual(["read_file"]);
    });

    it("answers a caller of another organization with a 404 and writes nothing", async () => {
      await listed(tool("write_file"));
      await approve({ name: "write_file", fingerprint: fp("write_file") });
      const other = await createTestContext({ orgSlug: "other" });

      const read = await send("GET", "", undefined, authHeaders(other));
      expect(read.status).toBe(404);

      const attempts: [string, string, unknown?][] = [
        ["POST", "/approvals", { tools: [{ name: "write_file", fingerprint: fp("write_file") }] }],
        ["DELETE", "/approvals/write_file"],
        ["POST", "/blocks", { tools: ["write_file"] }],
        ["DELETE", "/blocks/write_file"],
      ];
      for (const [method, path, body] of attempts) {
        const res = await send(method, path, body, authHeaders(other));
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 });
      }
      const after = await view();
      expect(after.approvals.map((a) => a.tool_name)).toEqual(["write_file"]);
      expect(after.blocks).toEqual([]);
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
    const ORG_BASE = `/api/org-integrations/${ID}/tool-policy`;
    const sendOrg = (method: string, path: string, body?: unknown, headers = orgOnlyHeaders(ctx)) =>
      app.request(`${ORG_BASE}${path}`, {
        method,
        headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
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

    it("pins a declared tool and a tool of an open catalog for every space", async () => {
      const openId = "@acme/open";
      await seedProxyIntegration(ctx, {
        ...remoteIntegrationManifest({ name: openId, displayName: "Open", tools_policy: {} }),
        allow_undeclared_tools: true,
      } as never);
      await listed(tool("read_file"));
      await snapshotTools({ orgId: ctx.orgId, packageId: openId }, [tool("any_tool")]);
      expect(
        (
          await sendOrg("POST", "/approvals", {
            tools: [{ name: "read_file", fingerprint: fp("read_file") }],
          })
        ).status,
      ).toBe(204);
      const openRes = await app.request(`/api/org-integrations/${openId}/tool-policy/approvals`, {
        method: "POST",
        headers: { ...orgOnlyHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ tools: [{ name: "any_tool", fingerprint: fp("any_tool") }] }),
      });
      expect(openRes.status).toBe(204);

      await listed(tool("read_file", "changed"));
      const inB = await secondSpace();
      for (const headers of [authHeaders(ctx), inB]) {
        expect(await entryIn(headers, "read_file")).toMatchObject({
          status: "pending",
          modified: true,
        });
      }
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
        expect.objectContaining({ tool_name: "write_file", level: "organization" }),
      ]);

      expect((await send("DELETE", "/approvals/write_file")).status).toBe(204);
      expect(await entryIn(authHeaders(ctx), "write_file")).toMatchObject({
        status: "available",
      });

      expect((await sendOrg("DELETE", "/approvals/write_file")).status).toBe(204);
      expect(await entryIn(inB, "write_file")).toMatchObject({ status: "pending" });
      const [event] = await db
        .select({ after: auditEvents.after })
        .from(auditEvents)
        .where(eq(auditEvents.action, "integration.tool.approval_revoked"));
      expect(event!.after).toEqual({
        toolName: "write_file",
        fingerprint: fp("write_file"),
        level: "organization",
      });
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

    it("refuses a space builder without org-integrations:configure, who may still decide for the space", async () => {
      await listed(tool("write_file"));
      const builder = await memberContext(ctx, "member", "builder");
      const res = await sendOrg(
        "POST",
        "/blocks",
        { tools: ["write_file"] },
        orgOnlyHeaders(builder),
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as Problem).code).toBe("forbidden");
      const read = await sendOrg("GET", "", undefined, orgOnlyHeaders(builder));
      expect(read.status).toBe(403);
      expect(await db.select().from(integrationToolBlocks)).toHaveLength(0);

      const space = await send("POST", "/blocks", { tools: ["write_file"] }, authHeaders(builder));
      expect(space.status).toBe(204);
    });

    it("refuses an API key, whatever it holds, writing nothing", async () => {
      await listed(tool("write_file"));
      const { rawKey } = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["integrations:read", "integrations:configure", "org-integrations:configure"],
      });
      const keyHeaders = { Authorization: `Bearer ${rawKey}`, "X-Org-Id": ctx.orgId };
      const writes: [string, string, unknown?][] = [
        ["POST", "/approvals", { tools: [{ name: "write_file", fingerprint: fp("write_file") }] }],
        ["POST", "/blocks", { tools: ["write_file"] }],
      ];
      for (const [method, path, body] of writes) {
        const res = await sendOrg(method, path, body, keyHeaders);
        expect({ path, status: res.status }).toEqual({ path, status: 403 });
      }
      expect(await db.select().from(integrationToolApprovals)).toHaveLength(0);
      expect(await db.select().from(integrationToolBlocks)).toHaveLength(0);
    });

    it("answers a package of another organization with a 404 and writes nothing", async () => {
      const other = await createTestContext({ orgSlug: "other" });
      for (const [method, path, body] of [
        ["GET", ""],
        ["POST", "/blocks", { tools: ["write_file"] }],
        ["DELETE", "/blocks/write_file"],
      ] as [string, string, unknown?][]) {
        const res = await sendOrg(method, path, body, orgOnlyHeaders(other));
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 });
      }
      expect(await db.select().from(integrationToolBlocks)).toHaveLength(0);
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

    it("refuses past the organization's limit, and no space approves past it", async () => {
      await listed(tool("write_file", "live"));
      await insertToolApprovals(
        orgPolicyTarget(ctx, ID),
        Array.from({ length: MAX_APPROVED_FINGERPRINTS_PER_TOOL }, (_, i) => ({
          toolName: "write_file",
          fingerprint: i.toString(16).padStart(64, "0"),
        })),
      );
      const tools = [{ name: "write_file", fingerprint: fp("write_file", "live") }];
      const refused = await sendOrg("POST", "/approvals", { tools });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "tool_approvals_limit" });
      const inSpace = await send("POST", "/approvals", { tools });
      expect(inSpace.status).toBe(409);
      expect(await inSpace.json()).toMatchObject({ code: "tool_governed_by_organization" });
      expect(await entryIn(authHeaders(ctx), "write_file")).toMatchObject({ status: "pending" });
    });

    it("lists no space approval of a tool the organization approved, and counts it again once the organization withdraws", async () => {
      await listed(tool("write_file", "v2"));
      await insertToolApprovals(orgPolicyTarget(ctx, ID), [
        { toolName: "write_file", fingerprint: fp("write_file", "v1") },
      ]);
      await insertToolApprovals(policyTarget(ctx, ID), [
        { toolName: "write_file", fingerprint: fp("write_file", "v2") },
      ]);
      expect((await view()).approvals).toEqual([
        expect.objectContaining({ tool_name: "write_file", level: "organization" }),
      ]);
      expect(await entryIn(authHeaders(ctx), "write_file")).toMatchObject({ status: "pending" });

      expect((await sendOrg("DELETE", "/approvals/write_file")).status).toBe(204);
      expect((await view()).approvals).toEqual([
        expect.objectContaining({ tool_name: "write_file", level: "space" }),
      ]);
      expect(await entryIn(authHeaders(ctx), "write_file")).toMatchObject({
        status: "available",
        approval_level: "space",
      });
    });

    it("judges an organization approval against the org's snapshots: a stale fingerprint is refused", async () => {
      await listed(tool("write_file", "Writes"));
      const res = await sendOrg("POST", "/approvals", {
        tools: [{ name: "write_file", fingerprint: fp("write_file", "Other") }],
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "tool_snapshot_stale" });
    });
  });
});

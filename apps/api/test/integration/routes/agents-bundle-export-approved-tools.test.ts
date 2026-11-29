// SPDX-License-Identifier: Apache-2.0
/**
 * `Appstrate-Space-Approved-Tools` on `GET /api/agents/:scope/:name/bundle`: the tools the exported
 * agent selects that run in the space only because the space approved their definition (not a tool
 * the organization approved, which stays approved in any of its spaces).
 */
import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  insertToolApprovals,
  orgPolicyTarget,
  policyTarget,
  snapshotTools,
  tool,
  toolFingerprint,
} from "../../helpers/tool-policy.ts";
import { seedPackage, seedPublishedVersion } from "../../helpers/seed.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";

const AGENT = "@acme/exporter" as const;
const INTEG = "@acme/files" as const;
const HEADER = "Appstrate-Space-Approved-Tools";
const app = getTestApp();

async function publish(
  id: `@${string}/${string}`,
  type: "agent" | "integration",
  ctx: TestContext,
  manifest: Record<string, unknown>,
) {
  await seedPackage({ id, type, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
  await seedPublishedVersion(id, "1.0.0", { manifest });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
}

describe("bundle export: space-approved tools header", () => {
  let ctx: TestContext;

  const exportBundle = async (selected: string[] | "*") => {
    await publish(AGENT, "agent", ctx, {
      name: AGENT,
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "Exporter",
      author: "tester",
      dependencies: { integrations: { [INTEG]: "^1.0.0" } },
      integrations_configuration: { [INTEG]: { tools: selected } },
    });
    return app.request(`/api/agents/${AGENT}/bundle`, { headers: authHeaders(ctx) });
  };

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "acme" });
    await publish(
      INTEG,
      "integration",
      ctx,
      remoteIntegrationManifest({
        name: INTEG,
        url: "https://mcp.example.com/mcp",
        tools_policy: { read_file: {} },
      }) as unknown as Record<string, unknown>,
    );
    await snapshotTools({ orgId: ctx.orgId, packageId: INTEG }, [
      tool("read_file"),
      tool("write_file"),
    ]);
  });

  const selections: { title: string; selected: string[] | "*" }[] = [
    {
      title: "names the selected tools that run here only by the space's approval",
      selected: ["read_file", "write_file"],
    },
    {
      title: "names every approved tool when the agent selects the wildcard of a closed catalog",
      selected: "*",
    },
  ];
  for (const c of selections) {
    it(c.title, async () => {
      // A pinned declared tool runs elsewhere without its approval: never named.
      await insertToolApprovals(policyTarget(ctx, INTEG), [
        { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
        { toolName: "read_file", fingerprint: toolFingerprint("read_file") },
      ]);
      const res = await exportBundle(c.selected);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(res.headers.get(HEADER)).toBe(encodeURIComponent(`${INTEG}:write_file`));
    });
  }

  it("percent-encodes each element, so a tool name with a comma or a non-ASCII character survives", async () => {
    const odd = "écrire,fichier";
    await insertToolApprovals(policyTarget(ctx, INTEG), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
      { toolName: odd, fingerprint: toolFingerprint(odd) },
    ]);
    const res = await exportBundle(["write_file", odd]);
    expect(res.status, await res.clone().text()).toBe(200);
    const elements = res.headers.get(HEADER)!.split(",");
    expect(elements.map((e) => decodeURIComponent(e)).sort()).toEqual(
      [`${INTEG}:write_file`, `${INTEG}:${odd}`].sort(),
    );
    expect(elements).toHaveLength(2);
  });

  it("does not name a tool the organization approved: it stays approved in any space of the organization", async () => {
    await snapshotTools({ orgId: ctx.orgId, packageId: INTEG }, [
      tool("read_file"),
      tool("write_file"),
      tool("delete_file"),
    ]);
    await insertToolApprovals(orgPolicyTarget(ctx, INTEG), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
    ]);
    await insertToolApprovals(policyTarget(ctx, INTEG), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
      { toolName: "delete_file", fingerprint: toolFingerprint("delete_file") },
    ]);
    const res = await exportBundle(["read_file", "write_file", "delete_file"]);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get(HEADER)).toBe(encodeURIComponent(`${INTEG}:delete_file`));
  });

  it("sets no header when nothing selected depends on an approval", async () => {
    const res = await exportBundle(["read_file"]);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.has(HEADER)).toBe(false);
  });

  it("imports into an organization that has approved nothing yet: the approvals follow the agent", async () => {
    await insertToolApprovals(policyTarget(ctx, INTEG), [
      { toolName: "write_file", fingerprint: toolFingerprint("write_file") },
    ]);
    const exported = await exportBundle(["read_file", "write_file"]);
    expect(exported.status, await exported.clone().text()).toBe(200);
    const bytes = await exported.arrayBuffer();

    await truncateAll();
    const dest = await createTestContext({ orgSlug: "acme" });
    const form = new FormData();
    form.append("file", new Blob([bytes]), "bundle.afps-bundle");
    const res = await app.request("/api/packages/import-bundle", {
      method: "POST",
      body: form,
      headers: authHeaders(dest),
    });
    expect(res.status, await res.clone().text()).toBe(201);
  });
});

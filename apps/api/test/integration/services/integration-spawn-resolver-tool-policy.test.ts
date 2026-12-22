// SPDX-License-Identifier: Apache-2.0

/**
 * Spawn resolver — the tool policy reaches the sidecar: the tools the space and the organization
 * block through `blockedTools`, and through `approvedToolFingerprints` the fingerprints the
 * organization approved for every exposed tool holding an approval (declared or not, closed or open
 * catalog) and for each undeclared tool the agent names on a closed remote catalog (`[]` when none
 * is approved).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import {
  MAX_APPROVED_FINGERPRINTS_PER_TOOL,
  OBSERVED_TOOLS_MAX_COUNT,
} from "@appstrate/core/sidecar-types";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  fillerApprovals,
  fillerFingerprint,
  insertToolApprovals,
  insertToolBlocks,
  orgPolicyTarget,
  policyTarget,
} from "../../helpers/tool-policy.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import { seedProxyConnection } from "../../helpers/credential-proxy-fixtures.ts";
import {
  agentSelectingTools,
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { bindAllConnections } from "../../helpers/bound-connections.ts";

const INTEG = "@orga/remote-mcp";
const FINGERPRINT = "a".repeat(64);

const manifest = (open: boolean) =>
  remoteIntegrationManifest({
    name: INTEG,
    version: "0.1.0",
    displayName: "Remote",
    url: "https://mcp.example.com/mcp",
    tools_policy: { search: {} },
    allowUndeclaredTools: open,
  });

const agentSelecting = (id: string, range: string, tools: string[] | "*") =>
  agentSelectingTools(id, tools, { name: "@orga/agent", range }) as never;

describe("resolveIntegrationSpawns — tool policy", () => {
  let ctx: TestContext;

  async function seed(open = false) {
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest(open),
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
  }

  async function spawn(tools: string[] | "*") {
    const { specs } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentSelecting(INTEG, "^0.1.0", tools),
      resolvedConnections: {},
    });
    expect(specs).toHaveLength(1);
    return specs[0]!;
  }

  const approve = (toolName: string) =>
    insertToolApprovals(orgPolicyTarget(ctx, INTEG), [{ toolName, fingerprint: FINGERPRINT }]);

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
  });

  it("names the tools the space blocked apart from the ones the manifest hides", async () => {
    await seed();
    await insertToolBlocks(policyTarget(ctx, INTEG), ["search"]);
    const spec = await spawn(["search"]);
    expect(spec.blockedTools).toEqual(["search"]);
    expect(spec.hiddenTools).toBeUndefined();
  });

  const cases: {
    title: string;
    open: boolean;
    approved: string[];
    tools: string[] | "*";
    fingerprints: Record<string, string[]> | undefined;
    allowlist?: string[] | undefined;
  }[] = [
    {
      title: "names the approved fingerprints of each undeclared tool, and none for a declared one",
      open: false,
      approved: ["write"],
      tools: ["search", "write", "delete"],
      fingerprints: { write: [FINGERPRINT], delete: [] },
    },
    {
      title: "sends no fingerprint map when every selected tool is declared",
      open: false,
      approved: [],
      tools: ["search"],
      fingerprints: undefined,
    },
    {
      title: "does not gate an open catalog",
      open: true,
      approved: [],
      tools: ["search", "write"],
      fingerprints: undefined,
    },
    {
      title: "expands a wildcard on a closed catalog to the declared and approved tools",
      open: false,
      approved: ["write"],
      tools: "*",
      fingerprints: { write: [FINGERPRINT] },
      allowlist: ["search", "write"],
    },
    {
      title: "leaves a wildcard on an open catalog unrestricted, its pinned tools gated",
      open: true,
      approved: ["write"],
      tools: "*",
      fingerprints: { write: [FINGERPRINT] },
      allowlist: undefined,
    },
    {
      title: "leaves a wildcard on an open catalog ungated when nothing is pinned",
      open: true,
      approved: [],
      tools: "*",
      fingerprints: undefined,
      allowlist: undefined,
    },
    {
      title: "gates a pinned declared tool of a closed catalog",
      open: false,
      approved: ["search"],
      tools: ["search"],
      fingerprints: { search: [FINGERPRINT] },
    },
    {
      title: "gates a pinned tool of an open catalog, declared or not, and only those",
      open: true,
      approved: ["search", "write"],
      tools: ["search", "write", "other"],
      fingerprints: { search: [FINGERPRINT], write: [FINGERPRINT] },
    },
  ];
  for (const c of cases) {
    it(c.title, async () => {
      await seed(c.open);
      for (const name of c.approved) await approve(name);
      const spec = await spawn(c.tools);
      expect(spec.approvedToolFingerprints).toEqual(c.fingerprints);
      if ("allowlist" in c) expect(spec.toolAllowlist).toEqual(c.allowlist);
    });
  }

  it("caps a tool's fingerprints to the spec limit, the newest approvals first", async () => {
    await seed();
    const total = MAX_APPROVED_FINGERPRINTS_PER_TOOL + 3;
    await insertToolApprovals(
      orgPolicyTarget(ctx, INTEG),
      fillerApprovals("write", total, { datedFrom: new Date(Date.UTC(2026, 0, 1)) }),
    );
    const sent = (await spawn(["write"])).approvedToolFingerprints!.write!;
    expect(sent).toHaveLength(MAX_APPROVED_FINGERPRINTS_PER_TOOL);
    expect(sent[0]).toBe(fillerFingerprint(total - 1));
  });

  it("carries the organization's fingerprints, newest first", async () => {
    await seed();
    const [first, second] = ["a", "b"].map((c) => c.repeat(64)) as [string, string];
    await insertToolApprovals(orgPolicyTarget(ctx, INTEG), [
      { toolName: "write", fingerprint: first },
    ]);
    expect((await spawn(["write"])).approvedToolFingerprints).toEqual({ write: [first] });
    await insertToolApprovals(orgPolicyTarget(ctx, INTEG), [
      { toolName: "write", fingerprint: second, approvedAt: new Date(Date.now() + 1000) },
    ]);
    expect((await spawn(["write"])).approvedToolFingerprints).toEqual({ write: [second, first] });
  });

  it("withholds the pinned tools past the bound a spec carries rather than leave them unchecked", async () => {
    await seed(true);
    const names = Array.from({ length: OBSERVED_TOOLS_MAX_COUNT + 2 }, (_, i) => `t${i}`);
    await insertToolApprovals(
      orgPolicyTarget(ctx, INTEG),
      names.map((toolName) => ({ toolName, fingerprint: FINGERPRINT })),
    );
    const spec = await spawn("*");
    const gated = Object.keys(spec.approvedToolFingerprints!);
    expect(gated).toHaveLength(OBSERVED_TOOLS_MAX_COUNT);
    expect([...gated, ...spec.hiddenTools!].sort()).toEqual([...names].sort());
  });
});

describe("resolveIntegrationSpawns — a withheld api_call", () => {
  const API = "@orga/driveish";
  let ctx: TestContext;

  let unavailable: { integrationId: string; name: string; reason: string }[] = [];

  async function spawnApi(
    blocks: string[],
    tools: string[] | "*" = ["api_call"],
    hidden?: string[],
  ) {
    await seedPackage({
      id: API,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: {
        ...apiIntegrationManifest({
          name: API,
          version: "1.0.0",
          apiCall: { authKey: "primary", uploadProtocols: ["google-resumable"] },
          auths: {
            primary: {
              type: "api_key",
              authorizedUris: ["https://api.example.com/**"],
              credentialFields: ["api_key"],
              delivery: { env: { TOKEN: { value: "{$credential.api_key}" } } },
            },
          },
        }),
        ...(hidden ? { hidden_tools: hidden } : {}),
      },
    });
    await seedSpacePackage(ctx.defaultSpaceId, API);
    await seedProxyConnection(ctx, API, "primary", { api_key: "k-1" });
    if (blocks.length > 0) await insertToolBlocks(policyTarget(ctx, API), blocks);
    const result = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentSelecting(API, "^1.0.0", tools),
      resolvedConnections: await bindAllConnections(API),
    });
    unavailable = result.unavailable;
    return result.specs[0];
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
  });

  const lost = (reason: string, ...names: string[]) =>
    names.map((name) => ({ integrationId: API, name, reason }));

  for (const tools of [["api_call"], ["api_upload"], ["api_call", "api_upload"]]) {
    it(`blocked, starts nothing for ${JSON.stringify(tools)} and names each`, async () => {
      expect(await spawnApi(["api_call"], tools)).toBeUndefined();
      expect(unavailable).toEqual(lost("blocked_in_space", ...tools));
    });
  }

  it("starts nothing for its blocked upload picked alone", async () => {
    expect(await spawnApi(["api_upload"], ["api_upload"])).toBeUndefined();
    expect(unavailable).toEqual(lost("blocked_in_space", "api_upload"));
  });

  it("hidden, starts nothing for a selection that spells it and names it", async () => {
    expect(await spawnApi([], ["api_call"], ["api_call"])).toBeUndefined();
    expect(unavailable).toEqual(lost("hidden_tools", "api_call"));
  });

  it("hidden, is not sent under every tool, nor its upload, and neither is named", async () => {
    const spec = (await spawnApi([], "*", ["api_call"]))!;
    expect(spec.apiCalls).toBeUndefined();
    expect(spec.hiddenTools).toEqual(["api_call", "api_upload"]);
    expect(unavailable).toEqual([]);
  });

  it("keeps the call without its hidden upload, which is no loss of the run", async () => {
    const spec = (await spawnApi([], ["api_call"], ["api_upload"]))!;
    expect(spec.apiCalls![0]!.uploadProtocols).toBeUndefined();
    expect(unavailable).toEqual([]);
  });

  it("keeps the call when only its upload companion is blocked", async () => {
    const spec = (await spawnApi(["api_upload"]))!;
    expect(spec.apiCalls).toHaveLength(1);
    expect(spec.apiCalls![0]!.uploadProtocols).toBeUndefined();
    expect(unavailable.map((t) => t.name)).toEqual(["api_upload"]);
  });
});

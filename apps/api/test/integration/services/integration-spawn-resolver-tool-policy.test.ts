// SPDX-License-Identifier: Apache-2.0

/**
 * Spawn resolver — the space's tool policy reaches the sidecar: the blocked tools through
 * `blockedTools`, and through `approvedToolFingerprints` the fingerprints approved for every
 * exposed tool holding an approval (declared or not, closed or open catalog) and for each
 * undeclared tool the agent names on a closed remote catalog (`[]` when none is approved).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import {
  MAX_APPROVED_FINGERPRINTS_PER_TOOL,
  OBSERVED_TOOLS_MAX_COUNT,
} from "@appstrate/core/sidecar-types";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  insertToolApprovals,
  insertToolBlocks,
  orgPolicyTarget,
  policyTarget,
} from "../../helpers/tool-policy.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import { seedProxyConnection } from "../../helpers/credential-proxy-fixtures.ts";
import {
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { bindAllConnections } from "../../helpers/bound-connections.ts";

const INTEG = "@orga/remote-mcp";
const FINGERPRINT = "a".repeat(64);

const manifest = (open: boolean) => ({
  ...remoteIntegrationManifest({
    name: INTEG,
    version: "0.1.0",
    displayName: "Remote",
    url: "https://mcp.example.com/mcp",
    tools_policy: { search: {} },
  }),
  ...(open ? { allow_undeclared_tools: true } : {}),
});

/** An agent selecting `tools` of one integration, at `range`. */
const agentSelecting = (id: string, range: string, tools: string[] | "*") =>
  ({
    schema_version: "0.2",
    type: "agent",
    name: "@orga/agent",
    version: "0.1.0",
    display_name: "Agent",
    dependencies: { integrations: { [id]: range } },
    integrations_configuration: { [id]: { tools } },
  }) as never;

describe("resolveIntegrationSpawns — space tool policy", () => {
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
    insertToolApprovals(policyTarget(ctx, INTEG), [{ toolName, fingerprint: FINGERPRINT }]);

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
      policyTarget(ctx, INTEG),
      Array.from({ length: total }, (_, i) => ({
        toolName: "write",
        fingerprint: i.toString(16).padStart(64, "0"),
        approvedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
      })),
    );
    const sent = (await spawn(["write"])).approvedToolFingerprints!.write!;
    expect(sent).toHaveLength(MAX_APPROVED_FINGERPRINTS_PER_TOOL);
    expect(sent[0]).toBe((total - 1).toString(16).padStart(64, "0"));
  });

  it("carries only the organization's fingerprints of a tool the organization approved", async () => {
    await seed();
    const [orgA, orgB, spaceB] = ["a", "b", "c"].map((c) => c.repeat(64)) as [
      string,
      string,
      string,
    ];
    await insertToolApprovals(orgPolicyTarget(ctx, INTEG), [
      { toolName: "write", fingerprint: orgA },
    ]);
    await insertToolApprovals(policyTarget(ctx, INTEG), [
      { toolName: "write", fingerprint: spaceB },
      { toolName: "other", fingerprint: spaceB },
    ]);
    // The space's approval of a tool the organization did not approve still counts.
    expect((await spawn(["write", "other"])).approvedToolFingerprints).toEqual({
      write: [orgA],
      other: [spaceB],
    });
    await insertToolApprovals(orgPolicyTarget(ctx, INTEG), [
      { toolName: "write", fingerprint: orgB, approvedAt: new Date(Date.now() + 1000) },
    ]);
    expect((await spawn(["write"])).approvedToolFingerprints).toEqual({ write: [orgB, orgA] });
  });

  it("withholds the pinned tools past the bound a spec carries rather than leave them unchecked", async () => {
    await seed(true);
    const names = Array.from({ length: OBSERVED_TOOLS_MAX_COUNT + 2 }, (_, i) => `t${i}`);
    await insertToolApprovals(
      policyTarget(ctx, INTEG),
      names.map((toolName) => ({ toolName, fingerprint: FINGERPRINT })),
    );
    const spec = await spawn("*");
    const gated = Object.keys(spec.approvedToolFingerprints!);
    expect(gated).toHaveLength(OBSERVED_TOOLS_MAX_COUNT);
    expect([...gated, ...spec.hiddenTools!].sort()).toEqual([...names].sort());
  });
});

describe("resolveIntegrationSpawns — a blocked api_call", () => {
  const API = "@orga/driveish";
  let ctx: TestContext;

  let unavailable: { integrationId: string; name: string; reason: string }[] = [];

  async function spawnApi(blocks: string[]) {
    await seedPackage({
      id: API,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: apiIntegrationManifest({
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
    });
    await seedSpacePackage(ctx.defaultSpaceId, API);
    await seedProxyConnection(ctx, API, "primary", { api_key: "k-1" });
    await insertToolBlocks(policyTarget(ctx, API), blocks);
    const result = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentSelecting(API, "^1.0.0", ["api_call"]),
      resolvedConnections: await bindAllConnections(API),
    });
    unavailable = result.unavailable;
    return result.specs[0];
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
  });

  it("is not granted to the run, upload companion included: a selection it empties starts nothing", async () => {
    expect(await spawnApi(["api_call"])).toBeUndefined();
    expect(unavailable).toEqual([
      { integrationId: API, name: "api_call", reason: "blocked_in_space" },
    ]);
  });

  it("keeps the call when only its upload companion is blocked", async () => {
    const spec = (await spawnApi(["api_upload"]))!;
    expect(spec.apiCalls).toHaveLength(1);
    expect(spec.apiCalls![0]!.uploadProtocols).toBeUndefined();
    expect(unavailable.map((t) => t.name)).toEqual(["api_upload"]);
  });
});

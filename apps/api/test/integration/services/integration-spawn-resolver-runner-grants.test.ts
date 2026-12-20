// SPDX-License-Identifier: Apache-2.0

/**
 * What the spawn resolver hands the sandbox of a local integration: an organization's never gets
 * the run's size nor a network, whatever its stored manifest asks (`_meta["dev.appstrate/runner"]`).
 * Those go to a system package only (`runnerGrants`), whose requested network becomes a deny-all
 * egress policy under `SANDBOX_EGRESS=closed`. This suite reads the resolver's output, the spec
 * the sandbox is started with.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { integrationConnections } from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { declaresSizedRunner, requestsProxyNetwork } from "@appstrate/core/integration";
import { SANDBOX_EGRESS_MODES, type SandboxEgress } from "@appstrate/core/sandbox-egress";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import { bindAllConnections } from "../../helpers/bound-connections.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import { __resetSystemIntegrationsForTest } from "../../../src/services/integration-client-registry.ts";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";

const INTEG = "@grantorg/runner";
const AGENT = "@grantorg/agent";

const manifest = {
  ...(localIntegrationManifest({
    name: INTEG,
    version: "1.0.0",
    auths: {
      primary: {
        type: "api_key",
        authorizedUris: ["https://api.example.com/**"],
        credentialFields: ["api_key"],
        delivery: httpHeaderDelivery({
          name: "Authorization",
          prefix: "Bearer ",
          field: "api_key",
        }),
      },
    },
    tools_policy: { search: {} },
  }) as unknown as Record<string, unknown>),
  _meta: { "dev.appstrate/runner": { sized: true, network: "proxy" } },
};

describe("resolveIntegrationSpawns — an organization's local runner", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "grantorg" });
    __resetSystemIntegrationsForTest();
  });

  it("gets neither the run's size nor the proxy network its manifest asks for", async () => {
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest,
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
    await db.insert(integrationConnections).values({
      integrationId: INTEG,
      authKey: "primary",
      accountId: "default",
      label: "default",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k-123" } }),
      identityClaims: {},
      scopesGranted: [],
      needsReconnection: false,
      expiresAt: null,
    });

    // The manifest does ask for both; the spec the sandbox gets carries neither.
    expect(declaresSizedRunner(manifest)).toBe(true);
    expect(requestsProxyNetwork(manifest)).toBe(true);
    for (const sandboxEgress of SANDBOX_EGRESS_MODES) {
      const result = await resolveIntegrationSpawns({
        spaceId: ctx.defaultSpaceId,
        actor: { type: "user", id: ctx.user.id },
        agentManifest: {
          schema_version: "0.2",
          type: "agent",
          name: AGENT,
          version: "1.0.0",
          display_name: "Agent",
          dependencies: { integrations: { [INTEG]: "^1.0.0" } },
          integrations_configuration: { [INTEG]: { tools: ["search"] } },
        },
        resolvedConnections: await bindAllConnections(INTEG),
        sandboxEgress,
      });
      expect(result.dropped).toEqual([]);
      expect(result.specs).toHaveLength(1);
      expect(result.specs[0]!.sourceKind).toBe("local");
      expect(result.specs[0]).not.toHaveProperty("network");
      expect(result.specs[0]).not.toHaveProperty("sized");
      expect(result).not.toHaveProperty("sandboxEgress");
    }
  });
});

describe("resolveIntegrationSpawns — the system sandbox's runner", () => {
  const SANDBOX_ID = "@appstrate/sandbox";
  let ctx: TestContext;
  let restoreSystem: () => void;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "grantsys" });
    restoreSystem = await installRuntimeBoundSystemPackages();
  });

  afterEach(() => restoreSystem());

  const resolveUnder = (sandboxEgress: SandboxEgress) =>
    resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: {
        schema_version: "0.2",
        type: "agent",
        name: AGENT,
        version: "1.0.0",
        display_name: "Agent",
        dependencies: { integrations: { [SANDBOX_ID]: "^1.0.0" } },
        integrations_configuration: { [SANDBOX_ID]: { required: true, tools: ["bash"] } },
      },
      resolvedConnections: {},
      integrationVersions: { [SANDBOX_ID]: { version: null, source: "system" } },
      sandboxEgress,
    });

  it("gets the proxy network it asks for under open egress", async () => {
    const result = await resolveUnder("open");
    expect(result.dropped).toEqual([]);
    expect(result.specs).toHaveLength(1);
    expect(result.specs[0]).toMatchObject({ network: "proxy", sized: true });
    expect(result.specs[0]).not.toHaveProperty("egress");
    expect(result.sandboxEgress).toBe("open");
  });

  it("gets a deny-all egress policy instead under closed egress, keeping its size", async () => {
    const result = await resolveUnder("closed");
    expect(result.dropped).toEqual([]);
    expect(result.specs).toHaveLength(1);
    expect(result.specs[0]).toMatchObject({
      sized: true,
      egress: { authorizedUris: [], declaredUris: [], allowAllUris: false },
    });
    expect(result.specs[0]).not.toHaveProperty("network");
    expect(result.sandboxEgress).toBe("closed");
  });
});

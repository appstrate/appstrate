// SPDX-License-Identifier: Apache-2.0

/**
 * Phase 4 security gate (spec §4.6): an OrchestratedStrategy connection with
 * `persistLoginSecret` stores the bootstrap secret in the v2 envelope's
 * NON-injectable `inputs` plane — the injection path (`decryptCredentialsToStringMap`)
 * can never read it, only the dedicated `inputs` reader can.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { integrationConnections } from "@appstrate/db/schema";
import {
  decryptCredentialsToStringMap,
  decryptCredentialInputsToStringMap,
} from "@appstrate/connect";
import {
  OrchestratedStrategy,
  type ConnectToolExecutor,
} from "../../../src/services/connect/orchestrated-strategy.ts";
import type { ConnectContext } from "../../../src/services/connect/strategy.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
  connectToolBlock,
} from "../../helpers/integration-manifests.ts";

function orchestratedManifest(name: string, persistLoginSecret: boolean): IntegrationManifest {
  return localIntegrationManifest({
    name,
    version: "0.1.0",
    displayName: "OrgaBusiness",
    description: "Form-login integration",
    auths: {
      session: {
        type: "custom",
        authorizedUris: ["https://saas.example.com/**"],
        credentialFields: ["identifiant", "mot_de_passe"],
        delivery: httpHeaderDelivery({ name: "Cookie", field: "JSESSIONID" }),
        connect: connectToolBlock({
          tool: "login",
          runAt: "run-start",
          persistLoginSecret,
          produces: ["JSESSIONID"],
        }),
      },
    },
  });
}

// Fake connect-run substrate: returns a captured session.
const fakeExecutor: ConnectToolExecutor = {
  run: async () => ({ outputs: { JSESSIONID: "sess-abc" }, expiresAt: null }),
};

describe("OrchestratedStrategy.complete — persistLoginSecret gating (§4.6)", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
  });

  function connectCtx(packageId: string): ConnectContext {
    return {
      scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      actor: { type: "user", id: ctx.user.id },
      integrationId: packageId,
      authKey: "session",
    } as ConnectContext;
  }

  it("stores outputs as injectables and the login secret as a NON-injectable input", async () => {
    const pkg = await seedPackage({
      id: "@orga/wajax",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: orchestratedManifest("@orga/wajax", true),
    });
    const strategy = new OrchestratedStrategy(fakeExecutor);

    const summary = await strategy.complete(connectCtx(pkg.id), {
      kind: "fields",
      credentials: { identifiant: "user1", mot_de_passe: "s3cr3t" },
    });

    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, summary.id));
    expect(row).toBeDefined();

    // The injection path sees ONLY the captured session output.
    const injectable = decryptCredentialsToStringMap(row!.credentialsEncrypted);
    expect(injectable).toEqual({ JSESSIONID: "sess-abc" });
    expect(JSON.stringify(injectable)).not.toContain("s3cr3t");

    // The login secret survives — but only via the dedicated input reader.
    const inputs = decryptCredentialInputsToStringMap(row!.credentialsEncrypted);
    expect(inputs).toEqual({ identifiant: "user1", mot_de_passe: "s3cr3t" });
  });

  it("does not persist any input plane when persistLoginSecret is off", async () => {
    const pkg = await seedPackage({
      id: "@orga/wajax2",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: orchestratedManifest("@orga/wajax2", false),
    });
    const strategy = new OrchestratedStrategy(fakeExecutor);

    const summary = await strategy.complete(connectCtx(pkg.id), {
      kind: "fields",
      credentials: { identifiant: "user1", mot_de_passe: "s3cr3t" },
    });

    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, summary.id));
    expect(decryptCredentialsToStringMap(row!.credentialsEncrypted)).toEqual({
      JSESSIONID: "sess-abc",
    });
    // Flat v1 blob → no inputs plane at all.
    expect(decryptCredentialInputsToStringMap(row!.credentialsEncrypted)).toEqual({});
  });

  it("refuses a login that lacks a required identity claim, storing nothing", async () => {
    const manifest = orchestratedManifest("@orga/wajax4", true);
    manifest.auths!.session!.required_identity_claims = ["user_id"];
    const pkg = await seedPackage({
      id: "@orga/wajax4",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest,
    });
    const connect = (identityClaims: Record<string, string>) =>
      new OrchestratedStrategy({
        run: async () => ({ outputs: { JSESSIONID: "s" }, expiresAt: null, identityClaims }),
      }).complete(connectCtx(pkg.id), {
        kind: "fields",
        credentials: { identifiant: "user1", mot_de_passe: "s3cr3t" },
      });

    await expect(connect({})).rejects.toMatchObject({
      code: "identity_claims_missing",
      status: 400,
    });
    expect(await db.select().from(integrationConnections)).toHaveLength(0);
    expect((await connect({ user_id: "42" })).identity_claims).toEqual({ user_id: "42" });
  });

  it("hands the executor field NAMES only — never the secret value", async () => {
    const pkg = await seedPackage({
      id: "@orga/wajax3",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: orchestratedManifest("@orga/wajax3", true),
    });
    let captured: Record<string, unknown> = {};
    const executor: ConnectToolExecutor = {
      run: async (exec) => {
        captured = { inputFields: exec.inputFields };
        return { outputs: { JSESSIONID: "s" }, expiresAt: null };
      },
    };
    await new OrchestratedStrategy(executor).complete(connectCtx(pkg.id), {
      kind: "fields",
      credentials: { identifiant: "user1", mot_de_passe: "s3cr3t" },
    });
    expect(captured.inputFields).toEqual(["identifiant", "mot_de_passe"]);
    expect(JSON.stringify(captured)).not.toContain("s3cr3t");
  });
});

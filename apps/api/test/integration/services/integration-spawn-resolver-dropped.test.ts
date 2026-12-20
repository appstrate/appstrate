// SPDX-License-Identifier: Apache-2.0

/**
 * "Make failure legible" — a run that starts WITHOUT an integration its agent
 * declared must say so.
 *
 * The spawn resolver deliberately degrades instead of failing: an agent whose
 * integrations are only partly connected still runs (the pre-flight picker
 * models that explicitly). Before this suite the degradation was invisible —
 * the drop was a server-side `logger.warn` and nothing else, so a run that
 * silently lost half its tools was indistinguishable, from the outside, from
 * an agent that simply never called them.
 *
 * Two halves are covered:
 *   1. `resolveIntegrationSpawns` returns every drop on `dropped[]` with a
 *      machine-readable `reason` (the resolver stays free of DB writes, so it
 *      remains testable without a run row).
 *   2. `droppedIntegrationSteps` turns each entry into ONE `warning` step of
 *      the run's transcript — the marker the run page reads back. It runs after
 *      `createRun` because `transcript_entries.run_id` is a hard FK.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { integrationConnections } from "@appstrate/db/schema";
import { warningSteps } from "../../helpers/transcript.ts";
import { recordRunStep } from "../../../src/services/state/transcript.ts";
import { encryptCredentialEnvelope } from "@appstrate/connect";

import type { DroppedIntegration } from "../../../src/services/integration-spawn-resolver.ts";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import {
  droppedIntegrationSteps,
  INTEGRATION_DROPPED_EVENT,
} from "../../../src/services/run-context-builder.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import { bindAllConnections } from "../../helpers/bound-connections.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage, seedRun } from "../../helpers/seed.ts";
import { __resetSystemIntegrationsForTest } from "../../../src/services/integration-client-registry.ts";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";

const INTEG = "@droporg/svc";
const AGENT = "@droporg/agent";

function integManifest(): Record<string, unknown> {
  return localIntegrationManifest({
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
  }) as unknown as Record<string, unknown>;
}

function agentManifest(
  config: Record<string, unknown> = { tools: ["search"] },
): Record<string, unknown> {
  return {
    schema_version: "0.2",
    type: "agent",
    name: AGENT,
    version: "1.0.0",
    display_name: "Agent",
    dependencies: { integrations: { [INTEG]: "^1.0.0" } },
    integrations_configuration: { [INTEG]: config },
  };
}

describe("resolveIntegrationSpawns — dropped[] degradation marker", () => {
  let ctx: TestContext;

  async function seedConnection() {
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
  }

  async function resolve() {
    return resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest(),
      resolvedConnections: await bindAllConnections(INTEG),
    });
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "droporg" });
    // The activation default reads the system-integration registry, which is a
    // BOOT constant: unread, it throws rather than quietly behaving as "none".
    // This suite never mounts the app, so it states the empty deployment
    // itself — otherwise the `not_active` case below degrades into
    // `resolve_error` and stops asserting anything about activation.
    __resetSystemIntegrationsForTest();
  });

  it("reports `not_found` when the declared integration package does not exist", async () => {
    // Nothing seeded at all — the agent declares an integration that is gone.
    const { specs, dropped } = await resolve();

    expect(specs).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.integrationId).toBe(INTEG);
    expect(dropped[0]!.reason).toBe("not_found");
  });

  it("reports `not_integration` when the declared id resolves to a package of another type", async () => {
    // The agent depends on `@droporg/svc` as an integration, but that id is a
    // skill — the mis-declaration a user hits after renaming/retyping a
    // dependency. The detail names the type actually found, so the operator
    // does not have to open the package to see the mismatch.
    await seedPackage({ id: INTEG, orgId: ctx.orgId, type: "skill", source: "local" });

    const { specs, dropped } = await resolve();

    expect(specs).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.reason).toBe("not_integration");
    expect(dropped[0]!.detail).toContain("skill");
  });

  it("reports `invalid_manifest` WITH the schema issues that made it invalid", async () => {
    // A package of the right type whose manifest fails `integrationManifestSchema`
    // — the shape a hand-edited or half-migrated manifest takes. `invalid_manifest`
    // is the one reason whose token alone tells the operator nothing, so the
    // detail must carry the validation issues.
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: { schema_version: "0.2", type: "integration", name: INTEG },
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
    await seedConnection();

    const { specs, dropped } = await resolve();

    expect(specs).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.reason).toBe("invalid_manifest");
    // `version` is one of the required members the seeded manifest omits; the
    // assertion is on a field NAME being present, which is the whole point of
    // the detail — a bare "invalid" verdict would pass a length check.
    expect(dropped[0]!.detail).toContain("version");
  });

  it("reports `not_active` when the integration exists but is not active in the space", async () => {
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: integManifest(),
    });
    await seedConnection();
    // Deliberately NOT installed in the space.

    const { specs, dropped } = await resolve();

    expect(specs).toHaveLength(0);
    expect(dropped).toEqual([{ integrationId: INTEG, reason: "not_active" }]);
  });

  async function seedIntegration() {
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: integManifest(),
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
  }

  it("reports `no_delivery`, naming the connection, when the bound row is gone", async () => {
    await seedIntegration();
    await seedConnection();
    const snapshot = await bindAllConnections(INTEG);
    await db.delete(integrationConnections).where(eq(integrationConnections.integrationId, INTEG));

    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest(),
      resolvedConnections: snapshot,
    });

    expect(specs).toHaveLength(0);
    expect(dropped).toEqual([
      { integrationId: INTEG, reason: "no_delivery", connectionLabel: "default" },
    ]);
  });

  it("reports `unbound` when the snapshot binds `[]` on purpose", async () => {
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: integManifest(),
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
    await seedConnection();

    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest(),
      resolvedConnections: { [INTEG]: [] },
    });

    expect(specs).toHaveLength(0);
    expect(dropped).toEqual([{ integrationId: INTEG, reason: "unbound" }]);
  });

  it("reports `unbound` for `[]` on an integration exposing no tool (bound for its scopes)", async () => {
    await seedIntegration();
    await seedConnection();

    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest({ tools: [], scopes: ["search.read"] }),
      resolvedConnections: { [INTEG]: [] },
    });

    expect(specs).toHaveLength(0);
    expect(dropped).toEqual([{ integrationId: INTEG, reason: "unbound" }]);
  });

  it("reports `no_tools_selected`, not `not_active`, for an inert integration switched off in the space", async () => {
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: integManifest(),
    });

    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest({ tools: [] }),
      resolvedConnections: null,
    });

    expect(specs).toHaveLength(0);
    expect(dropped).toEqual([{ integrationId: INTEG, reason: "no_tools_selected" }]);
  });

  it("reports `no_tools_selected` for an active integration whose selection is empty", async () => {
    await seedIntegration();

    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest({ tools: [] }),
      resolvedConnections: null,
    });

    expect(specs).toHaveLength(0);
    expect(dropped).toEqual([{ integrationId: INTEG, reason: "no_tools_selected" }]);
  });

  it("reports `resolve_error` — never a live pick — when the snapshot has no entry for an integration that exposes tools", async () => {
    await seedIntegration();
    // A connection the actor COULD use: picking it here is exactly what the
    // resolver must not do behind the cascade's back.
    await seedConnection();

    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest(),
      resolvedConnections: null,
    });

    expect(specs).toHaveLength(0);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.reason).toBe("resolve_error");
    expect(dropped[0]!.detail).toContain("snapshot");
  });

  it("fails the kickoff with a 503 — not a drop — when the credentials are under a missing kid", async () => {
    await seedIntegration();
    await seedConnection();
    await db
      .update(integrationConnections)
      .set({ credentialsEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
      .where(eq(integrationConnections.integrationId, INTEG));

    await expect(resolve()).rejects.toMatchObject({
      status: 503,
      code: "encryption_key_unavailable",
    });
  });

  it("leaves `dropped` empty on the happy path", async () => {
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: integManifest(),
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
    await seedConnection();

    const { specs, dropped } = await resolve();

    expect(specs).toHaveLength(1);
    expect(dropped).toEqual([]);
  });
});

/** The steps the launch hands its loop, stored as the loop stores them. */
async function recordDroppedIntegrations(
  scope: { orgId: string },
  runId: string,
  dropped: readonly DroppedIntegration[],
  unbound: Parameters<typeof droppedIntegrationSteps>[1] = [],
): Promise<void> {
  for (const step of droppedIntegrationSteps(dropped, unbound)) {
    await recordRunStep(scope, runId, step);
  }
}

describe("droppedIntegrationSteps — warning step", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "droporg" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent", source: "local" });
  });

  async function seedPendingRun(): Promise<string> {
    const run = await seedRun({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
    });
    return run.id;
  }

  it("writes ONE warn row per dropped integration, naming the integration and the reason", async () => {
    const runId = await seedPendingRun();
    const dropped: DroppedIntegration[] = [
      { integrationId: INTEG, reason: "not_active" },
      { integrationId: "@droporg/other", reason: "resolve_error", detail: "boom" },
    ];

    await recordDroppedIntegrations({ orgId: ctx.orgId }, runId, dropped);

    const rows = await warningSteps(runId, INTEGRATION_DROPPED_EVENT);

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // `warn`: the UI styles it as a degradation rather than a debug breadcrumb.
      expect(row.level).toBe("warn");
    }

    const first = rows.find((r) => r.data.integration_id === INTEG);
    expect(first).toBeDefined();
    expect(first!.data.reason).toBe("not_active");
    // The message is what an operator reads on the run page — it must name the
    // integration, not just the reason code.
    expect(first!.message).toContain(INTEG);
    expect(first!.message).toContain("not_active");

    const second = rows.find((r) => r.data.integration_id === "@droporg/other");
    expect(second).toBeDefined();
    expect(second!.data.reason).toBe("resolve_error");
    expect(second!.data.detail).toBe("boom");
    expect(second!.message).toContain("boom");
  });

  it("writes a `no_tools_selected` drop at `info`: the manifest chose it", async () => {
    const runId = await seedPendingRun();

    await recordDroppedIntegrations({ orgId: ctx.orgId }, runId, [
      { integrationId: INTEG, reason: "no_tools_selected" },
    ]);

    const [row] = await warningSteps(runId, INTEGRATION_DROPPED_EVENT);
    expect(row!.level).toBe("info");
    expect(row!.data.reason).toBe("no_tools_selected");
  });

  it("words an `unbound` drop as a missing binding, at `info` only when a layer chose none", async () => {
    const runId = await seedPendingRun();
    const chosen = "@droporg/chosen";

    await recordDroppedIntegrations(
      { orgId: ctx.orgId },
      runId,
      [
        { integrationId: INTEG, reason: "unbound" },
        { integrationId: chosen, reason: "unbound" },
      ],
      [
        { integrationId: INTEG, code: "must_choose_connection" },
        { integrationId: chosen, code: "integration_unbound", source: "admin_pin" },
      ],
    );

    const rows = await warningSteps(runId, INTEGRATION_DROPPED_EVENT);
    const byId = new Map(rows.map((r) => [r.data.integration_id, r]));
    expect(byId.get(INTEG)!.level).toBe("warn");
    expect(byId.get(INTEG)!.data.unbound_code).toBe("must_choose_connection");
    expect(byId.get(INTEG)!.message).toBe(
      `integration '${INTEG}' has no connection bound to this run (must_choose_connection) — its tools are unavailable to this run`,
    );
    expect(byId.get(chosen)!.level).toBe("info");
    expect(byId.get(chosen)!.data.reason).toBe("unbound");
    expect(byId.get(chosen)!.data.unbound_code).toBe("integration_unbound");
  });
});

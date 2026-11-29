// SPDX-License-Identifier: Apache-2.0

/**
 * The pre-deploy measurement of undeclared tools on closed remote catalogs
 * (`services/audit-undeclared-tool-selections.ts`).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedPackageVersion } from "../../helpers/seed.ts";
import {
  localIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { integrationToolSnapshots } from "@appstrate/db/schema";
import {
  auditUndeclaredToolSelections,
  snapshotTableExists,
} from "../../../src/services/audit-undeclared-tool-selections.ts";

const INTEGRATION_ID = "@audorg/remote";
const AGENT_ID = "@audorg/agent";

function remote(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...remoteIntegrationManifest({
      name: INTEGRATION_ID,
      tools_policy: { declared_tool: {} },
    }),
    ...extra,
  };
}

function agentManifest(selection: string[]): Record<string, unknown> {
  return {
    type: "agent",
    schema_version: "0.2",
    name: AGENT_ID,
    version: "1.0.0",
    display_name: "Audited",
    dependencies: { integrations: { [INTEGRATION_ID]: "^1.0.0" } },
    integrations_configuration: { [INTEGRATION_ID]: { tools: selection } },
  };
}

describe("auditUndeclaredToolSelections", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "audorg" });
  });

  async function seed(integration: Record<string, unknown>, selection: string[]): Promise<void> {
    await seedPackage({
      id: INTEGRATION_ID,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: integration,
    });
    await seedPackageVersion({
      packageId: INTEGRATION_ID,
      version: "1.0.0",
      manifest: integration,
    });
    await seedPackage({
      id: AGENT_ID,
      orgId: ctx.orgId,
      type: "agent",
      source: "local",
      createdBy: ctx.user.id,
      draftManifest: agentManifest(selection),
    });
    await seedPackageVersion({
      packageId: AGENT_ID,
      version: "1.0.0",
      manifest: agentManifest(selection),
    });
  }

  it("reports only the undeclared tool of a closed remote catalog", async () => {
    await seed(remote(), ["declared_tool", "extra_tool"]);
    const { selections } = await auditUndeclaredToolSelections();
    expect(selections.map((s) => s.artifact).sort()).toEqual(["1.0.0", "draft"]);
    for (const s of selections) {
      expect(s.orgId).toBe(ctx.orgId);
      expect(s.packageId).toBe(AGENT_ID);
      expect(s.integrationId).toBe(INTEGRATION_ID);
      expect(s.tools).toEqual(["extra_tool"]);
    }
  });

  it("reports nothing on an open catalog", async () => {
    await seed(remote({ allow_undeclared_tools: true }), ["declared_tool", "extra_tool"]);
    expect((await auditUndeclaredToolSelections()).selections).toEqual([]);
  });

  it("reports nothing on a non-remote source", async () => {
    await seed(
      {
        ...localIntegrationManifest({
          name: INTEGRATION_ID,
          auths: {},
          tools_policy: { declared_tool: {} },
        }),
      },
      ["declared_tool", "extra_tool"],
    );
    expect((await auditUndeclaredToolSelections()).selections).toEqual([]);
  });

  it("does not report a hidden tool", async () => {
    await seed(remote({ hidden_tools: ["secret_tool"] }), ["declared_tool", "secret_tool"]);
    expect((await auditUndeclaredToolSelections()).selections).toEqual([]);
  });

  it("reports the undeclared tools a snapshot lists, and none without a snapshot", async () => {
    await seed(remote({ hidden_tools: ["secret_tool"] }), ["declared_tool"]);
    expect((await auditUndeclaredToolSelections()).undeclaredListed).toEqual([]);

    const entry = (name: string) => ({
      name,
      fingerprint: `fp-${name}`,
      first_seen_at: new Date().toISOString(),
      changed_at: null,
      definition: null,
    });
    await db.insert(integrationToolSnapshots).values({
      orgId: ctx.orgId,
      packageId: INTEGRATION_ID,
      connectionId: null,
      tools: [entry("declared_tool"), entry("secret_tool"), entry("extra_b"), entry("extra_a")],
    });

    const { undeclaredListed } = await auditUndeclaredToolSelections();
    expect(undeclaredListed).toEqual([
      {
        orgId: ctx.orgId,
        integrationId: INTEGRATION_ID,
        system: false,
        tools: ["extra_a", "extra_b"],
        count: 2,
      },
    ]);
  });

  it("sees the snapshot table this release creates", async () => {
    expect(await snapshotTableExists()).toBe(true);
    expect((await auditUndeclaredToolSelections()).snapshotTable).toBe(true);
  });

  // Dropping the table would break every other test sharing the database: the absence is injected.
  it("still reports the selections, and skips the listed half, before the snapshot table exists", async () => {
    await seed(remote(), ["declared_tool", "extra_tool"]);
    await db.insert(integrationToolSnapshots).values({
      orgId: ctx.orgId,
      packageId: INTEGRATION_ID,
      connectionId: null,
      tools: [
        {
          name: "listed_tool",
          fingerprint: "fp",
          first_seen_at: new Date().toISOString(),
          changed_at: null,
          definition: null,
        },
      ],
    });
    const audit = await auditUndeclaredToolSelections({
      snapshotTableExists: async () => false,
    });
    expect(audit.snapshotTable).toBe(false);
    expect(audit.undeclaredListed).toEqual([]);
    expect(audit.selections.map((s) => s.tools)).toEqual([["extra_tool"], ["extra_tool"]]);
  });

  it("reports a system integration from a snapshot recorded for an org", async () => {
    const SYSTEM_ID = "@sys/remote";
    const manifest = {
      ...remoteIntegrationManifest({ name: SYSTEM_ID, tools_policy: { declared_tool: {} } }),
    };
    await seedPackage({
      id: SYSTEM_ID,
      orgId: null,
      type: "integration",
      source: "system",
      draftManifest: manifest,
    });
    await db.insert(integrationToolSnapshots).values({
      orgId: ctx.orgId,
      packageId: SYSTEM_ID,
      connectionId: null,
      tools: [
        {
          name: "extra_tool",
          fingerprint: "fp",
          first_seen_at: new Date().toISOString(),
          changed_at: null,
          definition: null,
        },
      ],
    });

    expect((await auditUndeclaredToolSelections()).undeclaredListed).toEqual([
      { orgId: ctx.orgId, integrationId: SYSTEM_ID, system: true, tools: ["extra_tool"], count: 1 },
    ]);
  });
});

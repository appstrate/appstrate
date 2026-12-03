// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's settings for a package (`org_package_settings`) reach every
 * door that launches or describes a run: a run, a schedule fire, the CLI's
 * run-config, the model configuration usage counts, and the deletion of the
 * model or proxy a row points at. The rule they all read is
 * `services/package-settings.ts`.
 *
 * What each launch test pins is the row the runtime is handed (`runs`), not an
 * intermediate object.
 */

import { describe, it, expect, beforeEach, beforeAll, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageSettings, runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import {
  configIdOf,
  seedAgent,
  seedOrgOffer,
  seedOrgPackageSettings,
  seedSchedule,
  seedSpace,
} from "../../helpers/seed.ts";
import { activatePackage, updateSpacePackage } from "../../../src/services/space-packages.ts";
import { createApiKeyCredential } from "../../../src/services/model-providers/credentials.ts";
import {
  createOrgModel,
  deleteOrgModel,
  setDefaultModel,
} from "../../../src/services/org-models.ts";
import { createOrgProxy, deleteOrgProxy } from "../../../src/services/org-proxies.ts";
import { listModelConfigs } from "../../../src/services/model-configs.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { _setOrchestratorForTesting } from "../../../src/services/orchestrator/index.ts";
import {
  createFakeOrchestrator,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";

const app = getTestApp();

const AGENT_ID = "@settingsorg/inherit-agent";
const UNROWED_AGENT_ID = "@settingsorg/unrowed-agent";

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    folder: { type: "string", default: "inbox" },
    subject: { type: "string" },
  },
  required: ["subject"],
} as const;

describe("organization package settings — inherited by every space", () => {
  let ctx: TestContext;
  let defaultModelId: string;
  let orgModelId: string;
  let spaceModelId: string;
  let orgProxyId: string;
  let spaceProxyId: string;
  /** The configuration holding only the model the organization pins on the package. */
  let orgOnlyConfigId: string;

  beforeAll(() => {
    _setOrchestratorForTesting(createFakeOrchestrator());
  });

  afterAll(() => {
    _setOrchestratorForTesting(null);
  });

  async function credentialConfig(label: string, providerId: string): Promise<string> {
    const { id } = await createApiKeyCredential({
      mayCreateConfig: true,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      ownerUserId: null,
      label,
      providerId,
      apiKey: "sk-test-not-a-real-key",
    });
    return configIdOf(id);
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "settingsorg" });
    await seedAgent({
      id: AGENT_ID,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: AGENT_ID,
        version: "0.1.0",
        type: "agent",
        description: "Agent whose organization pins its settings",
        input: { schema: INPUT_SCHEMA },
      },
      draftContent: "Write about {{subject}} in {{folder}}.",
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT_ID);

    const sharedConfig = await credentialConfig("Shared credential", "openai");
    orgOnlyConfigId = await credentialConfig("Org-only credential", "anthropic");
    defaultModelId = await createOrgModel(
      ctx.orgId,
      "Default GPT",
      "gpt-5.5",
      ctx.user.id,
      sharedConfig,
    );
    spaceModelId = await createOrgModel(
      ctx.orgId,
      "Space GPT",
      "gpt-5.4",
      ctx.user.id,
      sharedConfig,
    );
    orgModelId = await createOrgModel(
      ctx.orgId,
      "Org GPT",
      "claude-sonnet-4-5",
      ctx.user.id,
      orgOnlyConfigId,
    );
    await setDefaultModel(ctx.orgId, defaultModelId);
    orgProxyId = await createOrgProxy(
      ctx.orgId,
      "Org egress",
      "http://org.proxy.test:8080",
      ctx.user.id,
    );
    spaceProxyId = await createOrgProxy(
      ctx.orgId,
      "Space egress",
      "http://space.proxy.test:8080",
      ctx.user.id,
    );
  });

  const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });

  async function triggerRun(body: Record<string, unknown>): Promise<Response> {
    return app.request(`/api/agents/${AGENT_ID}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** The persisted row of the run the trigger response identifies. */
  async function persistedRun(res: Response) {
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    const [row] = await db.select().from(runs).where(eq(runs.id, body.id));
    await waitForRunPipelineSettled();
    return row!;
  }

  // ── a run ─────────────────────────────────────────────────

  it("a run launches with the organization's model, proxy and input values when the space sets none", async () => {
    await seedOrgPackageSettings(ctx.orgId, AGENT_ID, {
      modelId: orgModelId,
      proxyId: orgProxyId,
      inputSettings: { values: { folder: "org-folder" }, locked: [] },
    });

    const run = await persistedRun(await triggerRun({ input: { subject: "hello" } }));

    expect(run.modelId).toBe(orgModelId);
    expect(run.proxyLabel).toBe("Org egress");
    expect(run.input).toEqual({ folder: "org-folder", subject: "hello" });
  });

  it("the space's own settings win, and changing the organization's later does not touch them", async () => {
    await seedOrgPackageSettings(ctx.orgId, AGENT_ID, {
      modelId: orgModelId,
      proxyId: orgProxyId,
      inputSettings: { values: { folder: "org-folder" }, locked: [] },
    });
    await updateSpacePackage(scope(), AGENT_ID, {
      modelId: spaceModelId,
      proxyId: spaceProxyId,
      inputSettings: { values: { folder: "space-folder" }, locked: [] },
    });
    const expectSpaceSettings = (run: Awaited<ReturnType<typeof persistedRun>>) => {
      expect(run.modelId).toBe(spaceModelId);
      expect(run.proxyLabel).toBe("Space egress");
      expect(run.input).toEqual({ folder: "space-folder", subject: "hello" });
    };

    expectSpaceSettings(await persistedRun(await triggerRun({ input: { subject: "hello" } })));

    await seedOrgPackageSettings(ctx.orgId, AGENT_ID, {
      modelId: defaultModelId,
      proxyId: spaceProxyId,
      inputSettings: { values: { folder: "org-changed" }, locked: [] },
    });
    expectSpaceSettings(await persistedRun(await triggerRun({ input: { subject: "hello" } })));
  });

  it("a space's \"none\" proxy beats the organization's proxy", async () => {
    await seedOrgPackageSettings(ctx.orgId, AGENT_ID, { proxyId: orgProxyId });
    await updateSpacePackage(scope(), AGENT_ID, { proxyId: "none" });

    const run = await persistedRun(await triggerRun({ input: { subject: "hello" } }));

    expect(run.proxyLabel).toBeNull();
  });

  it("a field the organization locks refuses a launch input naming it, and runs with the space's value for it", async () => {
    await seedOrgPackageSettings(ctx.orgId, AGENT_ID, {
      inputSettings: { values: { folder: "org-folder" }, locked: ["folder"] },
    });
    // The space's own door stores a value for the field the organization locks.
    const saved = await app.request(`/api/agents/${AGENT_ID}/input-settings`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ values: { folder: "space-folder" }, locked_fields: [] }),
    });
    expect(saved.status).toBe(200);

    const refused = await triggerRun({ input: { subject: "hello", folder: "sent" } });
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { code?: string; detail?: string };
    expect(body.code).toBe("locked_input_field");
    expect(body.detail).toContain("folder");

    const run = await persistedRun(await triggerRun({ input: { subject: "hello" } }));
    expect(run.input).toEqual({ folder: "space-folder", subject: "hello" });
  });

  // ── a schedule fire ───────────────────────────────────────

  it("a schedule fire resolves the organization's model and input values", async () => {
    await seedOrgPackageSettings(ctx.orgId, AGENT_ID, {
      modelId: orgModelId,
      inputSettings: { values: { folder: "org-folder" }, locked: [] },
    });
    const schedule = await seedSchedule({
      packageId: AGENT_ID,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      input: { subject: "weekly digest" },
      versionOverride: "draft",
    });

    await triggerScheduledRun(schedule.id);

    const [row] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
    expect(row!.status).not.toBe("failed");
    expect(row!.modelId).toBe(orgModelId);
    expect(row!.input).toEqual({ folder: "org-folder", subject: "weekly digest" });
    await waitForRunPipelineSettled();
  });

  // ── the CLI's run-config ──────────────────────────────────

  it("run-config answers for a package placed here without a row, with the organization's values", async () => {
    await seedAgent({
      id: UNROWED_AGENT_ID,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
    });
    await seedOrgPackageSettings(ctx.orgId, UNROWED_AGENT_ID, {
      modelId: orgModelId,
      proxyId: orgProxyId,
      generationConfig: { temperature: 0.2 },
      inputSettings: { values: { folder: "org-folder" }, locked: ["folder"] },
    });

    const res = await app.request(
      `/api/spaces/${ctx.defaultSpaceId}/packages/${UNROWED_AGENT_ID}/run-config`,
      { headers: authHeaders(ctx) },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      generation: { temperature: 0.2 },
      modelId: orgModelId,
      proxyId: orgProxyId,
      input: { values: { folder: "org-folder" }, locked_fields: ["folder"] },
    });
  });

  it("run-config stays 404 for a package not placed in the space, whatever the organization sets", async () => {
    const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    await seedAgent({
      id: UNROWED_AGENT_ID,
      homeSpaceId: elsewhere.id,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
    });
    await seedOrgPackageSettings(ctx.orgId, UNROWED_AGENT_ID, { modelId: orgModelId });

    const res = await app.request(
      `/api/spaces/${ctx.defaultSpaceId}/packages/${UNROWED_AGENT_ID}/run-config`,
      { headers: authHeaders(ctx) },
    );

    expect(res.status).toBe(404);
    expect(((await res.json()) as { code?: string }).code).toBe("package_not_placed");
  });

  // ── model configuration usage ─────────────────────────────

  describe("model configuration usage counts", () => {
    const caller = () => ({ readsOrg: true, userId: ctx.user.id });
    const orgOnlyConfig = async () =>
      (await listModelConfigs(ctx.orgId, caller())).find((c) => c.id === orgOnlyConfigId)!;

    it("counts a model pinned only by the organization's row, for the agent and its schedule", async () => {
      expect((await orgOnlyConfig()).pinned_agent_count).toBe(0);
      await seedOrgPackageSettings(ctx.orgId, AGENT_ID, { modelId: orgModelId });
      await seedSchedule({
        packageId: AGENT_ID,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        enabled: true,
      });

      const config = await orgOnlyConfig();

      expect(config.pinned_agent_count).toBe(1);
      expect(config.pinned_schedule_count).toBe(1);
    });

    it("stops counting it where the space pins its own model", async () => {
      await seedOrgPackageSettings(ctx.orgId, AGENT_ID, { modelId: orgModelId });
      await seedSchedule({
        packageId: AGENT_ID,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        enabled: true,
      });
      await updateSpacePackage(scope(), AGENT_ID, { modelId: spaceModelId });

      const config = await orgOnlyConfig();

      expect(config.pinned_agent_count).toBe(0);
      expect(config.pinned_schedule_count).toBe(0);
    });

    it("counts the organization's pin once per agent, however many spaces inherit it", async () => {
      await seedOrgPackageSettings(ctx.orgId, AGENT_ID, { modelId: orgModelId });
      const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
      // Offered on by default: active in every space, `other` included, with no row.
      await seedOrgOffer(ctx.orgId, AGENT_ID, "on_by_default");
      expect(other.orgId).toBe(ctx.orgId);

      expect((await orgOnlyConfig()).pinned_agent_count).toBe(1);
    });
  });

  // ── deleting what a row points at ─────────────────────────

  it("deleting a model or a proxy clears the organization's pointer to it", async () => {
    await seedOrgPackageSettings(ctx.orgId, AGENT_ID, {
      modelId: orgModelId,
      proxyId: orgProxyId,
    });
    const stored = async () =>
      (
        await db.select().from(orgPackageSettings).where(eq(orgPackageSettings.packageId, AGENT_ID))
      )[0]!;

    await deleteOrgModel(ctx.orgId, orgModelId);
    expect(await stored()).toMatchObject({ modelId: null, proxyId: orgProxyId });

    await deleteOrgProxy(ctx.orgId, orgProxyId);
    expect(await stored()).toMatchObject({ modelId: null, proxyId: null });
  });
});

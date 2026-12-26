// SPDX-License-Identifier: Apache-2.0

/**
 * The admission of a message's use (`bindMessageModel`): the facts `beforeUsage` is asked with,
 * which a metering module quotes, and what is refused before it is asked.
 */

import { describe, it, expect, afterAll, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { organizations, orgModels } from "@appstrate/db/schema";
import { bindMessageModel, pickModel } from "../../../src/services/chat-messages/model.ts";
import { listOrgModels } from "../../../src/services/org-models.ts";
import { initProxyLimits } from "../../../src/services/proxy-limits.ts";
import { initSystemModelProviderKeys } from "../../../src/services/model-registry.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import {
  corruptCredentialBlob,
  seedModelConfigFor,
  seedOrgModel,
  seedOrgModelProviderKey,
} from "../../helpers/seed.ts";
import { loadModulesFromInstances, resetModules } from "../../../src/lib/modules/module-loader.ts";
import { restoreDiscoveredModules } from "../../helpers/test-modules.ts";
import type {
  AppstrateModule,
  ModuleInitContext,
  BeforeUsageParams,
  UsageRejection,
} from "@appstrate/core/module";

const SYSTEM_PRESET = "sys-chat-model";

/** The test organization and its session user, created fresh for each test. */
let ORG_ID = "";
let USER_ID = "";
/** An org-owned model whose configuration holds the org's own API key (not a system preset). */
let orgPresetId = "";
let orgKeyId = "";

/** An openai org model of a configuration provided by members: each member's own key serves it. */
async function seedUnboundOpenAiPreset(): Promise<string> {
  const model = await seedOrgModel({
    orgId: ORG_ID,
    configId: await seedModelConfigFor(ORG_ID, "openai", null, "members"),
    label: "Shared GPT",
    modelId: "gpt-5.5",
    enabled: true,
  });
  return model.id;
}

function fakeInitCtx(): ModuleInitContext {
  return {
    redisUrl: null,
    appUrl: "http://localhost:3000",
    getSendMail: async () => async () => {},
    getOrgOwnerEmails: async () => [],
    getOrgMembers: async () => [],
    getOrgName: async () => null,
    getAccountLocale: async () => "fr",
    services: {} as ModuleInitContext["services"],
  };
}

/** A module whose `beforeUsage` records its args and returns a scripted result. */
function gateModule(result: UsageRejection | null, calls: BeforeUsageParams[]): AppstrateModule {
  return {
    manifest: { id: "test-gate", name: "Gate", version: "0.0.0" },
    async init() {},
    hooks: {
      beforeUsage: async (params) => {
        calls.push(params);
        return result;
      },
    },
  };
}

/** Bind the model `presetId` to a message of the conversation `chs_1`. */
async function bind(presetId: string) {
  const listed = pickModel(await listOrgModels(ORG_ID, USER_ID), presetId);
  return bindMessageModel(
    { model: listed, generation: {}, choose: {} },
    { orgId: ORG_ID, userId: USER_ID, chatSessionId: "chs_1", runId: "run_1" },
  );
}

initProxyLimits();

describe("the admission of a message's use", () => {
  beforeEach(async () => {
    resetModules();
    await truncateAll();
    const ctx = await createTestContext();
    ORG_ID = ctx.orgId;
    USER_ID = ctx.user.id;
    // Register a real system-provided model so the gate can tell it apart from
    // an org's own preset (the whole credential decision hinges on this).
    seedTestModelProviders();
    initSystemModelProviderKeys([
      {
        id: "sys-key",
        providerId: "test-apikey",
        apiKey: "sk-system",
        models: [{ id: SYSTEM_PRESET, modelId: "gpt-4o-2024-08-06" }],
      },
    ]);
    // An org-owned preset: a model of a configuration holding a real org connection.
    const orgKey = await seedOrgModelProviderKey({
      orgId: ORG_ID,
      label: "Org key",
      providerId: "test-apikey",
      apiShape: "openai-completions",
      apiKey: "sk-org",
    });
    const model = await seedOrgModel({
      orgId: ORG_ID,
      configId: orgKey.configId!,
      label: "Org preset",
      modelId: "gpt-4o-2024-08-06",
      enabled: true,
    });
    orgPresetId = model.id;
    orgKeyId = orgKey.id;
  });

  afterAll(async () => {
    await restoreDiscoveredModules();
    initSystemModelProviderKeys([]);
    seedTestModelProviders();
  });

  /** The hook's questions from here on, each answered `verdict`. */
  async function gate(verdict: UsageRejection | null = null): Promise<BeforeUsageParams[]> {
    const calls: BeforeUsageParams[] = [];
    await loadModulesFromInstances([gateModule(verdict, calls)], fakeInitCtx());
    return calls;
  }

  it("refuses a model no credential of the author serves, before the hook", async () => {
    const calls = await gate();
    await expect(bind(await seedUnboundOpenAiPreset())).rejects.toMatchObject({
      status: 409,
      code: "model_credential_required",
    });
    expect(calls).toEqual([]);
  });

  it("refuses a listed model that serves no more, before the hook", async () => {
    const calls = await gate();
    const [listed] = (await listOrgModels(ORG_ID, USER_ID)).filter((m) => m.id === orgPresetId);
    const bindListed = () =>
      bindMessageModel(
        { model: pickModel([listed!]), generation: {}, choose: {} },
        { orgId: ORG_ID, userId: USER_ID, chatSessionId: "chs_1", runId: "run_1" },
      );
    // Its organization connection died since the list was read.
    await corruptCredentialBlob(orgKeyId);
    await expect(bindListed()).rejects.toMatchObject({ status: 409, code: "needs_reconnection" });
    await db.update(orgModels).set({ enabled: false }).where(eq(orgModels.id, orgPresetId));
    await expect(bindListed()).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("refuses an organization whose deletion is reserved, before the hook", async () => {
    const calls = await gate();
    const reserve = (deletingAt: Date | null) =>
      db.update(organizations).set({ deletingAt }).where(eq(organizations.id, ORG_ID));
    await reserve(new Date());
    await expect(bind(SYSTEM_PRESET)).rejects.toMatchObject({ status: 409, code: "org_deleting" });
    expect(calls).toEqual([]);

    await reserve(null);
    expect(await bind(SYSTEM_PRESET)).toHaveProperty("model");
    expect(calls).toHaveLength(1);
  });

  const payers: ["system" | "org" | "user", () => Promise<string>][] = [
    ["system", async () => SYSTEM_PRESET],
    ["org", async () => orgPresetId],
    [
      "user",
      async () => {
        await seedOrgModelProviderKey({
          orgId: ORG_ID,
          createdBy: USER_ID,
          ownerUserId: USER_ID,
          label: "Mine",
          providerId: "openai",
          apiKey: "sk-mine",
        });
        return seedUnboundOpenAiPreset();
      },
    ],
  ];
  it.each(payers)("asks the hook once, whoever pays: %s", async (credentialSource, preset) => {
    const presetId = await preset();
    const calls = await gate();
    expect(await bind(presetId)).toHaveProperty("model");
    expect(calls).toEqual([
      {
        orgId: ORG_ID,
        context: "chat",
        sessionId: "chs_1",
        credentialSource,
        executionPlane: "platform",
      },
    ]);

    const rejection = { code: "over_cap", message: "Soft cap reached", status: 402 };
    resetModules();
    await gate(rejection);
    expect(await bind(presetId)).toEqual({ rejection });
  });

  it("admits every use when no module provides the hook", async () => {
    expect(await bind(SYSTEM_PRESET)).toHaveProperty("model");
  });
});

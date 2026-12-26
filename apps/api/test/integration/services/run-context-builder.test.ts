// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for run-context-builder service.
 *
 * Tests ModelNotConfiguredError and signRunToken using the real
 * module graph (no mock.module needed — preload sets up DB/Redis/env).
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { packages, spacePackages } from "@appstrate/db/schema";
import { _resetCacheForTesting } from "@appstrate/env";
import { warningSteps } from "../../helpers/transcript.ts";
import { recordRunStep } from "../../../src/services/state/transcript.ts";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import {
  ModelGenerationError,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";
import {
  buildRunContext,
  GENERATION_SETTING_DROPPED_EVENT,
  ModelNotConfiguredError,
  ModelCredentialMissingError,
  modelCredentialIsPresent,
  droppedGenerationSettingSteps,
  type DroppedGenerationSetting,
} from "../../../src/services/run-context-builder.ts";
import { getPackage } from "../../../src/services/package-catalog.ts";
import { resolveModelCascade } from "../../../src/services/org-models.ts";
import { logger } from "../../../src/lib/logger.ts";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  seedOrgModel,
  seedOrgModelProviderKey,
  seedPackage,
  seedRun,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { signRunToken, parseSignedToken } from "../../../src/lib/run-token.ts";
import { updateSpacePackage } from "../../../src/services/space-packages.ts";
import { _setRunLimitsForTesting } from "../../../src/services/run-limits.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { upsertPinned } from "../../../src/services/state/package-persistence.ts";
import { PLATFORM_WRITER } from "../../../src/services/assistant/lock.ts";

// ─── ModelNotConfiguredError ────────────────────────────────

describe("ModelNotConfiguredError", () => {
  it("is an instance of Error", () => {
    const err = new ModelNotConfiguredError();
    expect(err).toBeInstanceOf(Error);
  });

  it("has name set to ModelNotConfiguredError", () => {
    const err = new ModelNotConfiguredError();
    expect(err.name).toBe("ModelNotConfiguredError");
  });

  it("has the expected message", () => {
    const err = new ModelNotConfiguredError();
    expect(err.message).toBe("No LLM model configured for this organization");
  });

  it("produces a stack trace", () => {
    const err = new ModelNotConfiguredError();
    expect(err.stack).toBeDefined();
    expect(err.stack).toContain("ModelNotConfiguredError");
  });

  it("can be caught as a generic Error", () => {
    let caught: Error | undefined;
    try {
      throw new ModelNotConfiguredError();
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(ModelNotConfiguredError);
    expect(caught).toBeInstanceOf(Error);
  });
});

// ─── modelCredentialIsPresent ──────────────────────────────

describe("modelCredentialIsPresent", () => {
  it("returns true for a non-empty key", () => {
    expect(modelCredentialIsPresent({ apiKey: "sk-abc123" })).toBe(true);
  });

  it("returns false for an empty-string key (the system-stub hang case)", () => {
    expect(modelCredentialIsPresent({ apiKey: "" })).toBe(false);
  });

  it("returns false for a whitespace-only key", () => {
    expect(modelCredentialIsPresent({ apiKey: "   " })).toBe(false);
    expect(modelCredentialIsPresent({ apiKey: "\t\n" })).toBe(false);
  });

  it("returns true for a key with surrounding whitespace but real content", () => {
    expect(modelCredentialIsPresent({ apiKey: "  sk-real  " })).toBe(true);
  });
});

// ─── ModelCredentialMissingError ───────────────────────────

describe("ModelCredentialMissingError", () => {
  it("is an instance of Error", () => {
    expect(new ModelCredentialMissingError("GPT-5")).toBeInstanceOf(Error);
  });

  it("has name set to ModelCredentialMissingError", () => {
    expect(new ModelCredentialMissingError("GPT-5").name).toBe("ModelCredentialMissingError");
  });

  it("carries the model label and mentions it in the message", () => {
    const err = new ModelCredentialMissingError("Claude Opus");
    expect(err.modelLabel).toBe("Claude Opus");
    expect(err.message).toContain("Claude Opus");
    expect(err.message).toContain("no API key");
  });

  it("is distinguishable from ModelNotConfiguredError via instanceof", () => {
    const err: Error = new ModelCredentialMissingError("X");
    expect(err instanceof ModelCredentialMissingError).toBe(true);
    expect(err instanceof ModelNotConfiguredError).toBe(false);
  });
});

// ─── signRunToken ──────────────────────────────────────

describe("signRunToken", () => {
  it("returns a string with runId and signature", () => {
    const token = signRunToken("run_test-123");
    expect(typeof token).toBe("string");
    expect(token).toContain("run_test-123");
  });

  it("token follows runId.signature format", () => {
    const runId = "run_format-check";
    const token = signRunToken(runId);
    const parts = token.split(".");
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe(runId);
    expect(parts[1]!.length).toBe(64); // SHA256 hex = 64 chars
  });

  it("produces deterministic tokens for the same runId", () => {
    const a = signRunToken("run_deterministic");
    const b = signRunToken("run_deterministic");
    expect(a).toBe(b);
  });

  it("produces different tokens for different runIds", () => {
    const a = signRunToken("run_aaa");
    const b = signRunToken("run_bbb");
    expect(a).not.toBe(b);
  });
});

describe("parseSignedToken", () => {
  it("round-trips a valid signed token", () => {
    const runId = "run_roundtrip-test";
    const token = signRunToken(runId);
    expect(parseSignedToken(token)).toBe(runId);
  });

  it("rejects a token with a tampered signature", () => {
    const token = signRunToken("run_tamper");
    const tampered = token.slice(0, -4) + "dead";
    expect(parseSignedToken(tampered)).toBeNull();
  });

  it("rejects a token without a dot separator", () => {
    expect(parseSignedToken("notokenhere")).toBeNull();
  });

  it("rejects an empty string", () => {
    expect(parseSignedToken("")).toBeNull();
  });
});

// ─── generation settings reaching the run ──────────────────
//
// Backing: Pi's deepseek-flash, which takes off/low/high/max — no `medium`.

describe("buildRunContext generation settings", () => {
  getTestApp(); // boots the model registry
  let ctx: TestContext;
  const agentId = "@genorg/agent";

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "genorg" });
    await seedPackage({
      orgId: ctx.orgId,
      id: agentId,
      type: "agent",
      homeSpaceId: ctx.defaultSpaceId,
      draftManifest: {
        name: agentId,
        version: "0.1.0",
        type: "agent",
        schema_version: "0.1",
        display_name: "Agent",
        description: "Generation settings",
      },
      draftContent: "Do the thing.",
    });
    await seedSpacePackage(ctx.defaultSpaceId, agentId);
  });

  async function flashModel(aliased: boolean): Promise<string> {
    const cred = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      providerId: "deepseek",
      apiShape: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-test",
    });
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId: cred.configId!,
      modelId: "deepseek-flash",
      aliased,
    });
    return model.id;
  }

  async function build(
    modelId: string,
    override: ModelGenerationSettings,
    scheduleId?: string,
    stored: ModelGenerationSettings = {},
    resolvedIntegrationVersions: Parameters<
      typeof buildRunContext
    >[0]["resolvedIntegrationVersions"] = {},
  ) {
    return buildRunContext({
      runId: `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      agent: (await getPackage(agentId, ctx.orgId))!,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      modelCascade: await resolveModelCascade(ctx.orgId, agentId, [modelId], null),
      input: {},
      modelIds: [modelId],
      generationConfig: stored,
      generationConfigOverride: override,
      resolvedIntegrationVersions,
      ...(scheduleId ? { scheduleId } : {}),
    });
  }

  it("records the network ceiling for a run whose sandbox runner requests a network only", async () => {
    const modelId = await flashModel(false);
    expect((await build(modelId, {})).plan.sandboxEgress).toBeUndefined();

    const SANDBOX_ID = "@appstrate/sandbox";
    const restoreSystem = await installRuntimeBoundSystemPackages();
    const previous = process.env.SANDBOX_EGRESS;
    process.env.SANDBOX_EGRESS = "closed";
    _resetCacheForTesting();
    try {
      const [row] = await db
        .select({ manifest: packages.draftManifest })
        .from(packages)
        .where(eq(packages.id, agentId));
      await db
        .update(packages)
        .set({
          draftManifest: {
            ...(row!.manifest as Record<string, unknown>),
            dependencies: { integrations: { [SANDBOX_ID]: "^1.0.0" } },
            integrations_configuration: { [SANDBOX_ID]: { required: true, tools: ["bash"] } },
          },
        })
        .where(eq(packages.id, agentId));
      const built = await build(
        modelId,
        {},
        undefined,
        {},
        {
          [SANDBOX_ID]: { version: null, source: "system" },
        },
      );
      expect(built.plan.sandboxEgress).toBe("closed");
      expect(built.plan.integrations?.map((spec) => [spec.network, spec.egress])).toEqual([
        [undefined, { authorizedUris: [], declaredUris: [], allowAllUris: false }],
      ]);
    } finally {
      if (previous === undefined) delete process.env.SANDBOX_EGRESS;
      else process.env.SANDBOX_EGRESS = previous;
      _resetCacheForTesting();
      restoreSystem();
    }
  });

  it("puts what the agent pinned in view, and nothing of it once its memory is off", async () => {
    const modelId = await flashModel(false);
    const actor = { type: "user", id: ctx.user.id } as const;
    const pinned = (key: string, content: unknown) =>
      upsertPinned(agentId, ctx.defaultSpaceId, ctx.orgId, actor, key, content, null);
    await pinned("preferences", "Always in Celsius");
    await pinned("checkpoint", { cursor: 12 });
    const shown = await build(modelId, {});
    expect(JSON.stringify(shown.context)).toContain("Always in Celsius");
    expect(shown.context.checkpoint).toEqual({ cursor: 12 });

    await db
      .update(spacePackages)
      .set({ memoryEnabled: false })
      .where(eq(spacePackages.packageId, agentId));
    const off = await build(modelId, {});
    expect(JSON.stringify(off.context)).not.toContain("Celsius");
    expect(off.context.checkpoint).toBeUndefined();
  });

  it("serves the tools of a memory while it is on, and no other loss once it is off", async () => {
    const restoreSystem = await installRuntimeBoundSystemPackages();
    try {
      const [row] = await db
        .select({ manifest: packages.draftManifest })
        .from(packages)
        .where(eq(packages.id, agentId));
      await db
        .update(packages)
        .set({
          draftManifest: {
            ...(row!.manifest as Record<string, unknown>),
            dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "^1.0.0" } },
            integrations_configuration: {
              [PLATFORM_INTEGRATION_ID]: { tools: ["note", "pin", "log"] },
            },
          },
        })
        .where(eq(packages.id, agentId));
      const modelId = await flashModel(false);
      const served = async () =>
        (
          await build(
            modelId,
            {},
            undefined,
            {},
            { [PLATFORM_INTEGRATION_ID]: { version: null, source: "system" } },
          )
        ).plan.integrations?.map((spec) => spec.toolAllowlist);
      expect(await served()).toEqual([["note", "pin", "log"]]);
      await db
        .update(spacePackages)
        .set({ memoryEnabled: false })
        .where(eq(spacePackages.packageId, agentId));
      expect(await served()).toEqual([["log"]]);
    } finally {
      restoreSystem();
    }
  });

  it("sends an aliased run the backing's nearest level, and records the requested one", async () => {
    const built = await build(await flashModel(true), { reasoning_level: "medium" });
    expect(built.plan.generationConfig?.reasoning_level).toBe("high");
    // The run row keeps the public level: the clamped one would name the backing's set.
    expect(built.generationConfig.reasoning_level).toBe("medium");
    expect(built.droppedGenerationSettings).toEqual([]);
  });

  it("still refuses a level the non-aliased model does not take", async () => {
    await expect(build(await flashModel(false), { reasoning_level: "medium" })).rejects.toThrow(
      ModelGenerationError,
    );
  });

  it("sizes the run from the size stored for the agent in the space, under the ceiling", async () => {
    const modelId = await flashModel(false);
    const space = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    expect((await build(modelId, {})).plan.resources.effective).toEqual({ memoryMb: 2048, cpu: 2 });

    await updateSpacePackage(PLATFORM_WRITER, space, agentId, { runSize: "s" });
    const sized = await build(modelId, {});
    expect(sized.plan.resources.effective).toEqual({ memoryMb: 1024, cpu: 1 });
    expect(sized.plan.resources.workload).toEqual({
      memoryBytes: 1024 * 1024 * 1024,
      nanoCpus: 1_000_000_000,
    });

    // A stored size the ceiling no longer allows runs at the ceiling: it was
    // written while the ceiling allowed it, then the operator lowered it.
    _setRunLimitsForTesting({ max_run_size: "xl" }, {});
    try {
      await updateSpacePackage(PLATFORM_WRITER, space, agentId, { runSize: "xl" });
    } finally {
      _setRunLimitsForTesting({}, {});
    }
    expect((await build(modelId, {})).plan.resources.effective).toEqual({ memoryMb: 2048, cpu: 2 });
  });

  /** A model Pi keeps no record of, declared reasoning by the org (#1736). */
  async function gatewayModel(aliased: boolean): Promise<string> {
    const cred = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      providerId: "openai-compatible",
      apiShape: "openai-completions",
      baseUrl: "http://localhost:11434/v1",
      apiKey: "sk-test",
    });
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId: cred.configId!,
      modelId: "my-reasoner",
      reasoning: true,
      aliased,
    });
    return model.id;
  }

  it("lets a declared-reasoning gateway model take off, low, medium and high", async () => {
    const modelId = await gatewayModel(false);
    for (const level of ["off", "low", "medium", "high"] as const) {
      const built = await build(modelId, { reasoning_level: level });
      expect(built.plan.generationConfig?.reasoning_level).toBe(level);
    }
    for (const level of ["minimal", "xhigh", "max"] as const) {
      await expect(build(modelId, { reasoning_level: level })).rejects.toThrow(
        ModelGenerationError,
      );
    }
  });

  it("sends an alias over a gateway model low for minimal, which the gateway never gets", async () => {
    const built = await build(await gatewayModel(true), { reasoning_level: "minimal" });
    expect(built.plan.generationConfig?.reasoning_level).toBe("low");
    expect(built.generationConfig.reasoning_level).toBe("minimal");
  });

  it("drops a schedule's refused setting for that fire and logs it", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const built = await build(
        await flashModel(false),
        { temperature: 0.3, reasoning_level: "medium" },
        "sched_1",
      );
      expect(built.generationConfig).toEqual({ temperature: 0.3 });
      expect(built.plan.generationConfig).toEqual({ temperature: 0.3 });
      expect(built.droppedGenerationSettings).toEqual([
        { setting: "reasoning_level", value: "medium" },
      ]);
      const call = warn.mock.calls.find(([, data]) =>
        JSON.stringify(data ?? {}).includes("sched_1"),
      );
      expect(call?.[1]).toMatchObject({ scheduleId: "sched_1", dropped: ["reasoning_level"] });
      expect(JSON.stringify(call)).not.toContain("medium");
    } finally {
      warn.mockRestore();
    }
  });

  it("drops a refused space default, unless the request sets that key itself", async () => {
    const modelId = await flashModel(false);
    const stored = { reasoning_level: "medium" } as const;

    const fromDefault = await build(modelId, {}, undefined, stored);
    expect(fromDefault.droppedGenerationSettings).toEqual([
      { setting: "reasoning_level", value: "medium" },
    ]);

    const overridden = await build(modelId, { reasoning_level: "high" }, undefined, stored);
    expect(overridden.droppedGenerationSettings).toEqual([]);
    expect(overridden.generationConfig.reasoning_level).toBe("high");
  });
});

describe("droppedGenerationSettingSteps — warning step", () => {
  let ctx: TestContext;
  const agentId = "@droporg/agent";

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "droporg" });
    await seedPackage({ id: agentId, orgId: ctx.orgId, type: "agent", source: "local" });
  });

  async function markerRows(dropped: DroppedGenerationSetting[]) {
    const run = await seedRun({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
    });
    for (const step of droppedGenerationSettingSteps("DeepSeek Flash", dropped)) {
      await recordRunStep({ orgId: ctx.orgId }, run.id, step);
    }
    return warningSteps(run.id, GENERATION_SETTING_DROPPED_EVENT);
  }

  it("writes ONE warn row per dropped setting, naming the setting, its value and the model", async () => {
    const rows = await markerRows([
      { setting: "reasoning_level", value: "high" },
      { setting: "temperature", value: 0.3 },
    ]);
    expect(rows).toHaveLength(2);
    const row = rows.find((r) => r.data.setting === "reasoning_level");
    expect(row).toMatchObject({ level: "warn" });
    expect(row!.data).toMatchObject({
      value: "high",
      model: "DeepSeek Flash",
      reason: "refused_by_model",
    });
    expect(row!.message).toBe(
      "generation setting 'reasoning_level' = 'high' is not accepted by model 'DeepSeek Flash' — ignored for this run",
    );
    const temperature = rows.find((r) => r.data.setting === "temperature");
    expect(temperature!.data).toMatchObject({ value: 0.3, reason: "refused_by_model" });
    expect(temperature!.message).toContain("'temperature' = 0.3 ");
  });

  it("writes nothing when nothing was dropped", async () => {
    expect(await markerRows([])).toHaveLength(0);
  });
});

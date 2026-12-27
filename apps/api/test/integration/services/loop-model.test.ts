// SPDX-License-Identifier: Apache-2.0

/**
 * The model calls of the loops this process hosts, on a model a key serves (`bindLoopModel`): what
 * its llm-proxy checks before the provider, and what it records.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { llmUsage, organizations } from "@appstrate/db/schema";
import type { BeforeUsageParams } from "@appstrate/core/module";
import { drainProxyMetering } from "../../../src/services/llm-proxy/metering.ts";
import { buildLlmProxyPrincipal } from "../../../src/services/llm-proxy/types.ts";
import { initSystemModelProviderKeys } from "../../../src/services/model-registry.ts";
import { loadModel } from "../../../src/services/org-models.ts";
import { getLlmProxyLimits, initProxyLimits } from "../../../src/services/proxy-limits.ts";
import { bindLoopModel, type LoopModelInput } from "../../../src/services/run-loop/loop-model.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { registerShapeGateway, seedTestModelProviders } from "../../helpers/model-providers.ts";
import { seedOrgModel, seedOrgModelProviderKey, seedRun } from "../../helpers/seed.ts";
import { withModules } from "../../helpers/test-modules.ts";

const PRESET = "house-model";
const ALIAS = "house-gemini";
const network = globalThis.fetch;

initProxyLimits();

describe("a loop's model calls, on a key", () => {
  let ctx: TestContext;
  let session: string;
  /** What the providers were asked. */
  let asked: { url: string; key: string | null; model?: string }[];

  beforeEach(async () => {
    await truncateAll();
    seedTestModelProviders();
    registerShapeGateway("test-gateway-google", "google-generative-ai");
    initSystemModelProviderKeys([
      {
        id: "sys-key",
        providerId: "test-apikey",
        baseUrlOverride: "https://api.openai.test/v1",
        apiKey: "sk-system",
        models: [{ id: PRESET, modelId: "upstream-model" }],
      },
      {
        id: "sys-google-key",
        providerId: "test-gateway-google",
        baseUrlOverride: "https://api.example.com/v1beta",
        apiKey: "AIza-system",
        models: [{ id: ALIAS, modelId: "gemini-SECRET", label: "House", aliased: true }],
      },
    ]);
    ctx = await createTestContext({ orgSlug: "loopmodel" });
    session = await seedConversation(ctx);
    asked = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const { model } = (await new Response(init?.body).json()) as { model?: string };
      asked.push({ url: String(url), key: new Headers(init?.headers).get("authorization"), model });
      return Response.json({
        id: "c1",
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 7, completion_tokens: 2 },
      });
    }) as unknown as typeof fetch;
  });

  afterEach(async () => {
    await drainProxyMetering(2_000);
    globalThis.fetch = network;
  });

  afterAll(() => {
    initSystemModelProviderKeys([]);
    seedTestModelProviders();
  });

  type Status = NonNullable<Parameters<typeof seedRun>[0]["status"]>;
  const seedLoop = {
    run: (status: Status) =>
      seedRun({ packageId: null, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, status }),
    message: (status: Status) => seedMessage(ctx, null, session, { status, entries: [] }),
  };

  const bind = async (runId: string, preset: string, spender?: LoopModelInput["spender"]) => {
    const model = (await loadModel(ctx.orgId, preset, null))!;
    const binding = bindLoopModel({ run: { id: runId, orgId: ctx.orgId }, model, spender });
    if (binding.authMode !== "proxy") throw new Error("expected a model the llm-proxy serves");
    return binding;
  };

  async function call(runId: string, spender?: LoopModelInput["spender"], preset = PRESET) {
    const { model, dispatch } = await bind(runId, preset, spender);
    return dispatch(`${model.baseUrl}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "another-model", messages: [{ role: "user", content: "hi" }] }),
    });
  }

  /** Whom the calls of the conversation's title are recorded for. */
  const title = (): LoopModelInput["spender"] => ({
    principal: buildLlmProxyPrincipal({
      apiKeyId: undefined,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    }),
    chatSessionId: session,
  });

  it("reach the model the run is bound to, whatever they name, metered on the run and admitted no second time", async () => {
    const { id: credentialId, configId } = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      apiShape: "openai-completions",
      baseUrl: "https://api.openai.test/v1",
      apiKey: "sk-org",
    });
    const own = await seedOrgModel({
      orgId: ctx.orgId,
      configId: configId!,
      modelId: "own-model",
      enabled: true,
    });
    const run = await seedLoop.run("running");
    const admitted: BeforeUsageParams[] = [];
    const gate = {
      manifest: { id: "gate", name: "Gate", version: "0.0.0" },
      init: async () => {},
      hooks: {
        beforeUsage: async (params: BeforeUsageParams) => {
          admitted.push(params);
          return { code: "quota_exceeded", message: "Credit quota exceeded", status: 402 };
        },
      },
    };
    await withModules([gate], async () => {
      for (const preset of [PRESET, own.id]) {
        expect((await call(run.id, undefined, preset)).status).toBe(200);
      }
    });

    expect(admitted).toEqual([]);
    const url = "https://api.openai.test/v1/chat/completions";
    expect(asked).toEqual([
      { url, key: "Bearer sk-system", model: "upstream-model" },
      { url, key: "Bearer sk-org", model: "own-model" },
    ]);
    const metered = {
      source: "proxy",
      runId: run.id,
      chatSessionId: null,
      apiKeyId: null,
      userId: null,
      inputTokens: 7,
      outputTokens: 2,
    };
    expect(await db.select().from(llmUsage).orderBy(llmUsage.id)).toMatchObject([
      { ...metered, model: PRESET, credentialSource: "system" },
      { ...metered, model: own.id, credentialSource: "org", credentialId },
    ]);
  });

  it.each(["run", "message"] as const)("are refused once the %s is over", async (kind) => {
    for (const status of ["pending", "running"] as const) {
      expect((await call((await seedLoop[kind](status)).id)).status).toBe(200);
    }
    asked = [];
    for (const status of ["success", "cancelled"] as const) {
      expect((await call((await seedLoop[kind](status)).id)).status).toBe(400);
    }
    expect(asked).toEqual([]);
  });

  it("go on after the message is over for the title of its conversation, recorded on the conversation", async () => {
    const { id } = await seedLoop.message("success");
    expect((await call(id, title())).status).toBe(200);
    expect(await db.select().from(llmUsage)).toMatchObject([
      { source: "proxy", runId: null, chatSessionId: session, userId: ctx.user.id },
    ]);
  });

  it("are refused for an organization whose deletion is reserved, a title's too", async () => {
    const { id } = await seedLoop.message("running");
    await db
      .update(organizations)
      .set({ deletingAt: new Date() })
      .where(eq(organizations.id, ctx.orgId));
    for (const spender of [undefined, title()]) {
      const refused = await call(id, spender);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "org_deleting" });
    }
    expect(asked).toEqual([]);
  });

  it("are held to LLM_PROXY_LIMITS.max_request_bytes", async () => {
    const { model, dispatch } = await bind((await seedLoop.run("running")).id, PRESET);
    const refused = await dispatch(`${model.baseUrl}/chat/completions`, {
      method: "POST",
      body: " ".repeat(getLlmProxyLimits().max_request_bytes + 1),
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("max_request_bytes");
    expect(asked).toEqual([]);
  });

  it("are answered under the name of a Gemini alias, never its backing's", async () => {
    const { model, dispatch } = await bind((await seedLoop.run("running")).id, ALIAS);
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      urls.push(String(url));
      return new Response(
        `data: {"candidates":[],"modelVersion":"gemini-SECRET-001","usageMetadata":{"promptTokenCount":7}}\r\n\r\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;
    const answer = await dispatch(
      `${model.baseUrl}/models/${model.id}:streamGenerateContent?alt=sse`,
      { method: "POST", body: JSON.stringify({ contents: [] }) },
    );
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(text).toContain(`"modelVersion":"${ALIAS}"`);
    expect(text).not.toContain("SECRET");
    expect(urls).toEqual([
      "https://api.example.com/v1beta/models/gemini-SECRET:streamGenerateContent?alt=sse",
    ]);
  });
});

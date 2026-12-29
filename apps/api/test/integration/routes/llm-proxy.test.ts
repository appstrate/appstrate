// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for `/api/llm-proxy/*` — server-side model injection
 * for remote-backed AFPS runs.
 *
 * Pinned contract:
 *
 *   1. Bearer auth only. API keys with `llm-proxy:call` pass. Cookie
 *      sessions refused with 403. Missing scope refused with 403.
 *
 *   2. Request body.model (a segment of the URL on Gemini's wire) is a preset
 *      id — the platform substitutes the real upstream model id before forwarding. `loadModel()` resolves
 *      against `org_models` + `model_provider_credentials`.
 *
 *   3. Protocol mismatch (preset.api != route.api) → 400.
 *
 *   4. Non-streaming JSON: usage is parsed server-side and persisted into
 *      `llm_usage` (source='proxy') with cost_usd derived from the preset's cost.
 *      Failures in the upstream bubble as-is; no usage row is minted.
 *
 *   5. Streaming SSE: the response passes through verbatim to the caller,
 *      while a tapped copy accumulates usage asynchronously.
 *
 *   6. `X-Run-Id` header is persisted on the usage row for per-run rollup.
 *
 * We stub `globalThis.fetch` to intercept the upstream call — no real
 * network traffic leaves the test harness.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, spyOn } from "bun:test";
import { classifyModelError } from "@appstrate/core/model-error";
import { isRetryableAssistantError, llmProxyClientTarget } from "@appstrate/runner-pi";
import { and, eq } from "drizzle-orm";
import { encryptCredentials } from "@appstrate/connect";
import { db } from "@appstrate/db/client";
import { llmUsage, modelConfigs, modelProviderCredentials, orgModels } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { logger } from "../../../src/lib/logger.ts";
import { isRelayedResponse } from "../../../src/lib/proxy-status.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { initSystemModelProviderKeys } from "../../../src/services/model-registry.ts";
import { registerShapeGateway, seedTestModelProviders } from "../../helpers/model-providers.ts";
import { resetModules } from "../../../src/lib/modules/module-loader.ts";
import { restoreDiscoveredModules } from "../../helpers/test-modules.ts";
import {
  seedApiKey,
  seedEndUser,
  seedModelConfigFor,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
  seedOrgModel,
  seedPackage,
  seedRun,
  seedSpace,
} from "../../helpers/seed.ts";
import { TEST_OAUTH_MODEL_ID, TEST_OAUTH_PROVIDER_ID } from "../../helpers/test-oauth-provider.ts";
import {
  listOrgModelProviderCredentials,
  updateModelProviderCredential,
} from "../../../src/services/model-providers/credentials.ts";
import { getCache } from "../../../src/infra/index.ts";
import {
  LlmProxyUnsupportedModelError,
  proxyLlmCall,
} from "../../../src/services/llm-proxy/core.ts";
import { drainProxyMetering } from "../../../src/services/llm-proxy/metering.ts";
import { openaiResponsesAdapter } from "../../../src/services/llm-proxy/openai-responses.ts";
import type { LlmProxyPrincipal } from "../../../src/services/llm-proxy/types.ts";
import { clearResolvedModelCache } from "../../../src/services/resolved-model-cache.ts";
import { loadModel } from "../../../src/services/org-models.ts";
import {
  isSetAside,
  readQuotaSetAside,
} from "../../../src/services/model-providers/quota-set-aside.ts";

const app = getTestApp();

/**
 * `openai` and `mistral` keep their production endpoint, so the wire-shape tests below reach the
 * allowlisted mock (`api.*.test`) through a gateway configuration of the same wire format. Only
 * `openai-compatible` (completions) and `anthropic-compatible` ship as gateways.
 */
const RESPONSES_GATEWAY = "test-gateway-openai-responses";
const MISTRAL_GATEWAY = "test-gateway-mistral-conversations";
const GOOGLE_GATEWAY = "test-gateway-google-generative-ai";

beforeAll(() => {
  seedTestModelProviders();
  registerShapeGateway(RESPONSES_GATEWAY, "openai-responses");
  registerShapeGateway(MISTRAL_GATEWAY, "mistral-conversations");
  registerShapeGateway(GOOGLE_GATEWAY, "google-generative-ai");
});
afterAll(() => seedTestModelProviders());

interface Harness {
  ctx: TestContext;
  apiKey: string;
  presetId: string;
  credentialId: string;
}

async function buildHarness(overrides?: {
  apiShape?: string;
  baseUrl?: string;
  modelId?: string;
  upstreamKey?: string;
  scopes?: string[];
  aliased?: boolean;
  providerId?: string;
}): Promise<Harness> {
  const ctx = await createTestContext({ orgSlug: "llmproxyorg" });
  const providerKey = await seedOrgModelProviderKey({
    orgId: ctx.orgId,
    label: "Upstream",
    providerId: overrides?.providerId,
    apiShape: overrides?.apiShape ?? "openai-completions",
    baseUrl: overrides?.baseUrl ?? "https://api.openai.test/v1",
    apiKey: overrides?.upstreamKey ?? "sk-upstream-42",
  });
  const model = await seedOrgModel({
    orgId: ctx.orgId,
    configId: providerKey.configId!,
    label: "Preset",
    modelId: overrides?.modelId ?? "gpt-4o-2024-08-06",
    enabled: true,
    aliased: overrides?.aliased ?? false,
    cost: { input: 5, output: 15, cacheRead: 0, cacheWrite: 0 },
  });
  const key = await seedApiKey({
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    createdBy: ctx.user.id,
    scopes: overrides?.scopes ?? ["llm-proxy:call"],
  });
  return {
    ctx,
    apiKey: key.rawKey,
    presetId: model.id,
    credentialId: providerKey.id,
  };
}

function authHeaders(h: Harness, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${h.apiKey}`,
    "X-Org-Id": h.ctx.orgId,
    "X-Space-Id": h.ctx.defaultSpaceId,
    "Content-Type": "application/json",
    ...extra,
  };
}

// Swap globalThis.fetch per-test so the proxy's upstream call can be
// controlled without touching the network. The signature is intentionally
// narrow — Bun's `typeof fetch` carries a `preconnect` member we don't
// need to implement for the proxy's one-shot call, so we cast at the
// assignment boundary.
type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
// Captured once at load: re-capturing per mock would save the previous mock
// when a test mocks twice, and leak it into every later file in the process.
const realFetch = globalThis.fetch;
function mockUpstream(impl: FetchImpl): void {
  globalThis.fetch = impl as unknown as typeof fetch;
}
function restoreFetch(): void {
  globalThis.fetch = realFetch;
}

describe("POST /api/llm-proxy/openai-completions/v1/chat/completions", () => {
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  it("forwards the request with the substituted model and records usage", async () => {
    const h = await buildHarness();
    let captured: { url: string; init?: RequestInit } | null = null;

    mockUpstream(async (input, init) => {
      captured = {
        url: typeof input === "string" ? input : (input as URL).toString(),
        init,
      };
      return new Response(
        JSON.stringify({
          id: "chatcmpl_x",
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 42,
            prompt_tokens_details: { cached_tokens: 30 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h, {
        "x-opencode-session": "ses_abc",
        "x-vendor-foo": "bar",
        "X-Run-Id": "",
        "X-Forwarded-For": "10.0.0.1",
      }),
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { usage?: { prompt_tokens: number } };
    expect(json.usage?.prompt_tokens).toBe(100);

    expect(captured).not.toBeNull();
    // The proxy forwards directly to the preset's upstream baseUrl —
    // `joinUpstreamUrl(resolved.baseUrl, llmProxyUpstreamPath(…))`.
    expect(captured!.url).toBe("https://api.openai.test/v1/chat/completions");
    const forwardedHeaders = new Headers(captured!.init?.headers as Record<string, string>);
    expect(forwardedHeaders.get("authorization")).toBe("Bearer sk-upstream-42");
    // The SDK's own headers ride through; the caller's credential, the
    // platform's routing headers and its network identity do not.
    expect(forwardedHeaders.get("x-opencode-session")).toBe("ses_abc");
    expect(forwardedHeaders.get("x-vendor-foo")).toBe("bar");
    for (const name of ["x-org-id", "x-space-id", "x-run-id", "x-forwarded-for"]) {
      expect(forwardedHeaders.get(name)).toBeNull();
    }
    const forwardedBody = JSON.parse(new TextDecoder().decode(captured!.init?.body as Uint8Array));
    expect(forwardedBody.model).toBe("gpt-4o-2024-08-06");
    expect(forwardedBody.messages).toEqual([{ role: "user", content: "hi" }]);

    // Metering row — `recordUsage` is awaited on the non-streaming path,
    // so the row is committed before the response returns. No sleep needed.
    const [row] = await db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId));
    expect(row).toBeDefined();
    expect(row!.model).toBe(h.presetId);
    expect(row!.realModel).toBe("gpt-4o-2024-08-06");
    // `cached_tokens ⊂ prompt_tokens`, so the metering row stores the cache-MISS
    // remainder (100 − 30 = 70) as inputTokens and the 30 cache reads separately
    // — the two are billed as disjoint buckets, never double-counted.
    expect(row!.inputTokens).toBe(70);
    expect(row!.outputTokens).toBe(42);
    expect(row!.cacheReadTokens).toBe(30);
    expect(row!.apiKeyId).toBeDefined();
    expect(row!.userId).toBeNull();
    expect(row!.runId).toBeNull();
    // cost = 70*5/1M + 42*15/1M + 30*0/1M = 0.00035 + 0.00063 = 0.00098
    // (the client-facing body still echoes prompt_tokens=100 verbatim, above).
    expect(row!.costUsd).toBeCloseTo(0.00098, 6);
  });

  it("forces stream_options.include_usage on an ORG-owned preset too", async () => {
    // Usage reporting is opt-in on this wire. Forcing it only for SYSTEM presets
    // left every org-owned streaming call unpriced whenever the caller SDK
    // omitted the flag — the row landed with zero tokens and the org's own
    // `runs.cost` under-reported. The adapter now forces it for every preset.
    const h = await buildHarness();
    let forwardedBody: Record<string, unknown> | null = null;
    mockUpstream(async (_input, init) => {
      forwardedBody = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as Record<
        string,
        unknown
      >;
      return new Response(
        `data: {"id":"c1","choices":[{"delta":{"content":"ok"}}]}\n\n` +
          `data: {"id":"c1","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n` +
          `data: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({
        model: h.presetId,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    await res.text();

    expect(forwardedBody).toMatchObject({ stream_options: { include_usage: true } });
  });

  it("records an accountable zero row when a 2xx carries no parseable usage", async () => {
    // The provider was paid for this call. Recording nothing made it invisible
    // to `runs.cost` AND to the billing cursor; it is now a marked zero row.
    const h = await buildHarness();
    mockUpstream(
      async () =>
        new Response(JSON.stringify({ id: "chatcmpl_x", choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId));
    expect(row).toBeDefined();
    expect(row!.inputTokens).toBe(0);
    expect(row!.outputTokens).toBe(0);
    expect(row!.costUsd).toBe(0);
    // Marked so ops can count and locate every paid-but-unpriced call.
    expect(row!.requestId?.startsWith("usage-unparsed:")).toBe(true);
  });

  it("returns 403 when the API key is missing llm-proxy:call scope", async () => {
    const h = await buildHarness({ scopes: ["runs:read"] });
    mockUpstream(async () => new Response("should not be called", { status: 599 }));

    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(403);
  });

  it("returns 400 when the preset does not exist for the org", async () => {
    const h = await buildHarness();
    mockUpstream(async () => new Response("should not be called", { status: 599 }));
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({
        model: "m_nonexistent",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(400);
  });

  it("surfaces 409 model_provider_unregistered for a preset whose provider is not registered", async () => {
    // A provider module dropped from MODULES leaves the credential, and the preset bound to it,
    // naming a provider this instance does not register.
    const h = await buildHarness({ providerId: "@gone/provider" });
    let upstreamCalled = false;
    mockUpstream(async () => {
      upstreamCalled = true;
      return new Response("should not be called", { status: 599 });
    });
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("model_provider_unregistered");
    expect(upstreamCalled).toBe(false);
  });

  it("answers 503 encryption_key_unavailable for a preset whose credential is under a missing kid", async () => {
    const h = await buildHarness();
    await db
      .update(modelProviderCredentials)
      .set({ credentialsEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
      .where(eq(modelProviderCredentials.id, h.credentialId));
    let upstreamCalled = false;
    mockUpstream(async () => {
      upstreamCalled = true;
      return new Response("should not be called", { status: 599 });
    });
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("encryption_key_unavailable");
    expect(res.headers.get("proxy-status")).toBe("appstrate; error=proxy_configuration_error");
    expect(upstreamCalled).toBe(false);
  });

  it("answers a neutral, logged 500 when the preset cannot be loaded, never a permanent 400", async () => {
    const h = await buildHarness();
    clearResolvedModelCache();
    let upstreamCalled = false;
    mockUpstream(async () => {
      upstreamCalled = true;
      return new Response("should not be called", { status: 599 });
    });
    const select = db.select.bind(db) as (fields?: Record<string, unknown>) => unknown;
    const selects = spyOn(db, "select").mockImplementation(((fields?: Record<string, unknown>) => {
      if (fields && "configProviderId" in fields) throw new Error("connection terminated: db-host");
      return select(fields);
    }) as unknown as typeof db.select);
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
        method: "POST",
        headers: authHeaders(h),
        body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
      });
      const body = await res.text();
      expect(res.status).toBe(500);
      expect(res.headers.get("proxy-status")).toBe("appstrate; error=proxy_internal_error");
      expect(JSON.parse(body)).toMatchObject({ code: "internal_error" });
      expect(body).not.toContain("db-host");
      expect(errors).toHaveBeenCalledWith(
        "Unhandled error",
        expect.objectContaining({ error: expect.stringContaining("db-host") }),
      );
      // What the run loop and the chat read off this answer.
      const failure = `${res.status} ${body}`;
      expect(
        isRetryableAssistantError({ stopReason: "error", errorMessage: failure } as Parameters<
          typeof isRetryableAssistantError
        >[0]),
      ).toBe(true);
      expect(classifyModelError({ message: failure }).category).toBe("upstream_unavailable");
      expect(upstreamCalled).toBe(false);
    } finally {
      selects.mockRestore();
      errors.mockRestore();
    }
  });

  it("returns 400 when the preset uses a different protocol family", async () => {
    const h = await buildHarness({ apiShape: "anthropic-messages" });
    mockUpstream(async () => new Response("should not be called", { status: 599 }));
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(400);
    // Non-aliased presets keep the actionable detail — the message names the
    // preset's actual protocol family so the caller can pick the right route.
    expect(await res.text()).toContain("anthropic-messages");
  });

  it("refuses a `stream` that is not a boolean, before any upstream call", async () => {
    const h = await buildHarness();
    let upstreamCalled = false;
    mockUpstream(async () => {
      upstreamCalled = true;
      return new Response(null);
    });
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [], stream: "true" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_request", param: "stream" });
    expect(upstreamCalled).toBe(false);
  });

  it("masks the backing protocol family on an apiShape mismatch for an aliased preset", async () => {
    // For an alias the public DTO nulls apiShape (`projectAliasedModel`), so
    // the mismatch message must not name the backing family either.
    const h = await buildHarness({ apiShape: "anthropic-messages", aliased: true });
    mockUpstream(async () => new Response("should not be called", { status: 599 }));
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("anthropic");
    expect(text).toContain("is not served by this endpoint");
  });

  it("forwards upstream errors verbatim without recording usage", async () => {
    const h = await buildHarness();
    mockUpstream(
      async () =>
        new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
    );

    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(429);

    // Upstream-error path never reaches `recordUsage` (see core.ts:114),
    // so there's no async write to wait for — assert directly.
    const rows = await db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId));
    expect(rows).toHaveLength(0);
  });

  it("relays an upstream 401 as the provider's: Proxy-Status, no platform challenge", async () => {
    const h = await buildHarness();
    mockUpstream(
      async () =>
        new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    );
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("proxy-status")).toBe("appstrate; received-status=401");
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("stops serving the org's key once upstream rejected it INTEGRATION_REFRESH_MAX_FAILURES times", async () => {
    const h = await buildHarness();
    let upstreamCalls = 0;
    mockUpstream(async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    });
    const call = () =>
      app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
        method: "POST",
        headers: authHeaders(h),
        body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
      });
    for (let i = 0; i < 5; i++) expect((await call()).status).toBe(401);

    const [row] = await db
      .select({ failures: modelProviderCredentials.refreshFailureCount })
      .from(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, h.credentialId));
    expect(row!.failures).toBe(5);
    const listed = await listOrgModelProviderCredentials({
      orgId: h.ctx.orgId,
      userId: h.ctx.user.id,
      readsOrg: true,
      writesOrg: true,
      deletesOrg: true,
      connects: true,
      createsConfigs: true,
    });
    expect(listed.find((c) => c.id === h.credentialId)!.needs_reconnection).toBe(true);
    expect((await call()).status).not.toBe(401);
    expect(upstreamCalls).toBe(5);
  });

  it("a successful call ends the org key's rejection streak", async () => {
    const h = await buildHarness();
    const statuses = [401, 401, 200];
    mockUpstream(
      async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl_x",
            choices: [{ message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
          { status: statuses.shift()!, headers: { "content-type": "application/json" } },
        ),
    );
    const call = () =>
      app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
        method: "POST",
        headers: authHeaders(h),
        body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
      });
    const failures = (n: number) =>
      db
        .select({ id: modelProviderCredentials.id })
        .from(modelProviderCredentials)
        .where(
          and(
            eq(modelProviderCredentials.id, h.credentialId),
            eq(modelProviderCredentials.refreshFailureCount, n),
          ),
        );
    await call();
    await call();
    expect(await failures(2)).toHaveLength(1);
    expect((await call()).status).toBe(200);
    await waitForRow(() => failures(0));
  });

  it("marks its own refusal with a Proxy-Status error", async () => {
    const h = await buildHarness();
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: "no-such-preset", messages: [] }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("proxy-status")).toBe("appstrate; error=proxy_internal_response");
  });

  it.each([
    [
      "unreachable",
      new Error("Unable to connect"),
      502,
      "upstream_unreachable",
      "destination_unavailable",
      "error",
    ],
    [
      "silent",
      new DOMException("deadline exceeded", "TimeoutError"),
      504,
      "upstream_timeout",
      "http_response_timeout",
      "warn",
    ],
  ] as const)(
    "answers an %s upstream as its own failure, never a 500",
    async (_, thrown, status, code, proxyError, level) => {
      const h = await buildHarness();
      mockUpstream(async () => {
        throw thrown;
      });
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      const error = spyOn(logger, "error").mockImplementation(() => {});
      try {
        const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
          method: "POST",
          headers: authHeaders(h),
          body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
        });
        expect(res.status).toBe(status);
        expect(((await res.json()) as { code: string }).code).toBe(code);
        expect(res.headers.get("proxy-status")).toBe(`appstrate; error=${proxyError}`);
        // One line: `warn` for a silent provider, `error` for an upstream this
        // platform could not reach at all (it may be its own egress).
        const lines = { warn: warn.mock.calls, error: error.mock.calls };
        expect(lines[level].map(([msg]) => msg)).toEqual(["llm-proxy: upstream fetch failed"]);
        expect(lines[level === "warn" ? "error" : "warn"]).toEqual([]);
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    },
  );

  it("answers an upstream whose host does not resolve with 502 upstream_unresolvable", async () => {
    const h = await buildHarness({ baseUrl: "https://llm.nonexistent.invalid/v1" });
    mockUpstream(async () => new Response("should not be called", { status: 599 }));
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe("upstream_unresolvable");
    expect(body.detail).not.toContain("nonexistent");
    expect(res.headers.get("proxy-status")).toBe("appstrate; error=dns_error");
  });

  it("refuses a model whose upstream is in a blocked range with 403 blocked_target", async () => {
    const h = await buildHarness({ baseUrl: "http://169.254.169.254/v1" });
    mockUpstream(async () => new Response("should not be called", { status: 599 }));
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe("blocked_target");
    expect(body.detail).not.toContain("169.254");
    expect(res.headers.get("proxy-status")).toBe("appstrate; error=destination_ip_prohibited");
  });

  it("rejects cookie sessions with 403 (bearer-only)", async () => {
    const h = await buildHarness();
    mockUpstream(async () => new Response("should not be called", { status: 599 }));

    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: {
        Cookie: h.ctx.cookie,
        "X-Org-Id": h.ctx.orgId,
        "X-Space-Id": h.ctx.defaultSpaceId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { detail?: string };
    expect(body.detail ?? "").toMatch(/auth method/i);
  });

  it("rejects a malformed body with 400 (no upstream call)", async () => {
    const h = await buildHarness();
    let upstreamHit = false;
    mockUpstream(async () => {
      upstreamHit = true;
      return new Response("x", { status: 200 });
    });
    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: "not-json",
    });
    expect(res.status).toBe(400);
    expect(upstreamHit).toBe(false);
  });
});

describe("POST /api/llm-proxy/anthropic-messages/v1/messages", () => {
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  it("forwards with x-api-key and merges SSE usage frames", async () => {
    const h = await buildHarness({
      providerId: "anthropic-compatible",
      apiShape: "anthropic-messages",
      baseUrl: "https://api.anthropic.test",
      modelId: "claude-opus-4-5-20251101",
      upstreamKey: "sk-ant-42",
    });

    let captured: { url: string; headers: Headers; bodyBytes: Uint8Array } | null = null;

    const sseBody =
      `event: message_start\n` +
      `data: {"type":"message_start","message":{"usage":{"input_tokens":150,"cache_read_input_tokens":100,"cache_creation_input_tokens":20,"output_tokens":1}}}\n\n` +
      `event: content_block_delta\n` +
      `data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n` +
      `event: message_delta\n` +
      `data: {"type":"message_delta","usage":{"output_tokens":77}}\n\n` +
      `event: message_stop\n` +
      `data: {"type":"message_stop"}\n\n`;

    mockUpstream(async (input, init) => {
      captured = {
        url: typeof input === "string" ? input : (input as URL).toString(),
        headers: new Headers(init?.headers as Record<string, string>),
        bodyBytes: init?.body as Uint8Array,
      };
      return new Response(sseBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const res = await app.request("/api/llm-proxy/anthropic-messages/v1/messages", {
      method: "POST",
      headers: authHeaders(h, { "anthropic-version": "2024-10-01" }),
      body: JSON.stringify({
        model: h.presetId,
        max_tokens: 512,
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    // No upstream vendor sends this, and both header paths here derive from the
    // upstream reply — so without an explicit set it never appeared, and an
    // nginx in front delivered the whole completion in one batch at the end.
    // `/api/realtime/*` sets it directly (chat turns included); this is the other producer.
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const echoedBody = await res.text();
    expect(echoedBody).toBe(sseBody);

    expect(captured).not.toBeNull();
    expect(captured!.url).toBe("https://api.anthropic.test/v1/messages");
    expect(captured!.headers.get("x-api-key")).toBe("sk-ant-42");
    expect(captured!.headers.get("anthropic-version")).toBe("2024-10-01");
    const forwardedBody = JSON.parse(new TextDecoder().decode(captured!.bodyBytes));
    expect(forwardedBody.model).toBe("claude-opus-4-5-20251101");

    // SSE tap is genuinely async: the response stream is tee'd, and the
    // metering insert only runs once the tap copy has been fully drained
    // and parsed. There's no observable signal we can synchronously
    // await from the test (the route discards the metering promise on
    // purpose so a slow DB doesn't block the response). Poll until the
    // row materialises instead of guessing a sleep length.
    const row = await waitForRow(() =>
      db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId)).limit(1),
    );
    expect(row.inputTokens).toBe(150);
    expect(row.outputTokens).toBe(77);
    expect(row.cacheReadTokens).toBe(100);
    expect(row.cacheWriteTokens).toBe(20);
    expect(row.api).toBe("anthropic-messages");
  });
});

/**
 * Poll a query until it returns a row, or the deadline elapses. Used
 * exclusively by the SSE-streaming metering test where the insert is
 * tee'd off the response stream and cannot be awaited synchronously.
 *
 * Polling beats a fixed `setTimeout`: the test passes as soon as the
 * insert lands (no padding), and stops cleanly with a clear error if
 * the contract regresses (no quiet timeout, no "tests pass on fast
 * machines / fail on CI" flakes).
 */
async function waitForRow<T>(
  query: () => Promise<T[]>,
  { timeoutMs = 1000, intervalMs = 10 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await query();
    if (rows.length > 0) return rows[0]!;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitForRow: row never materialised within ${timeoutMs}ms`);
}

describe("POST /api/llm-proxy/mistral-conversations/v1/chat/completions", () => {
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  it("forwards with Authorization: Bearer and substitutes the model id", async () => {
    const h = await buildHarness({
      providerId: MISTRAL_GATEWAY,
      apiShape: "mistral-conversations",
      baseUrl: "https://api.mistral.test",
      modelId: "mistral-large-latest",
      upstreamKey: "mistral-upstream-99",
    });

    let captured: { url: string; headers: Headers; bodyBytes: Uint8Array } | null = null;

    mockUpstream(async (input, init) => {
      captured = {
        url: typeof input === "string" ? input : (input as URL).toString(),
        headers: new Headers(init?.headers as Record<string, string>),
        bodyBytes: init?.body as Uint8Array,
      };
      return new Response(
        JSON.stringify({
          id: "x",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await app.request("/api/llm-proxy/mistral-conversations/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "salut" }],
        temperature: 0.5,
      }),
    });

    expect(res.status).toBe(200);
    expect(captured).not.toBeNull();
    // Direct upstream — the Mistral SDK convention appends
    // `/v1/chat/completions` to its serverURL, mirrored by the proxy's
    // `llmProxyUpstreamPath` ("/v1/chat/completions"). Preset `baseUrl` is bare.
    expect(captured!.url).toBe("https://api.mistral.test/v1/chat/completions");
    expect(captured!.headers.get("Authorization")).toBe("Bearer mistral-upstream-99");
    const forwardedBody = JSON.parse(new TextDecoder().decode(captured!.bodyBytes));
    expect(forwardedBody.model).toBe("mistral-large-latest");
    expect(forwardedBody.temperature).toBe(0.5);

    const [row] = await db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId));
    expect(row).toBeDefined();
    expect(row!.api).toBe("mistral-conversations");
    expect(row!.inputTokens).toBe(200);
    expect(row!.outputTokens).toBe(80);
  });

  it("returns 400 when the preset uses a different protocol family", async () => {
    const h = await buildHarness({ apiShape: "openai-completions" });
    const res = await app.request("/api/llm-proxy/mistral-conversations/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/llm-proxy/google-generative-ai/{preset}/v1beta/models/{model}:streamGenerateContent", () => {
  const BACKING = "gemini-SECRET";
  const CONTENTS = [{ role: "user", parts: [{ text: "hi" }] }];

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  const googleHarness = () =>
    buildHarness({
      providerId: GOOGLE_GATEWAY,
      apiShape: "google-generative-ai",
      baseUrl: "https://api.example.com/v1beta",
      modelId: BACKING,
      upstreamKey: "AIza-upstream",
    });

  function generate(
    h: Harness,
    init: {
      method?: string;
      query?: string;
      body?: Record<string, unknown>;
      headers?: Record<string, string>;
    } = {},
  ) {
    const { method = "streamGenerateContent", query = "?alt=sse" } = init;
    const base = `/api/llm-proxy/google-generative-ai/${h.presetId}/v1beta`;
    return app.request(`${base}/models/any-model:${method}${query}`, {
      method: "POST",
      headers: authHeaders(h, init.headers),
      body: JSON.stringify({ contents: CONTENTS, ...init.body }),
    });
  }

  function mockGoogle(answer: () => Response) {
    const calls: Array<{ url: string; headers: Headers; body: unknown }> = [];
    mockUpstream(async (input, init) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)),
      });
      return answer();
    });
    return calls;
  }

  const ANSWER = [
    { promptTokenCount: 100, candidatesTokenCount: 1 },
    {
      promptTokenCount: 100,
      cachedContentTokenCount: 30,
      candidatesTokenCount: 12,
      thoughtsTokenCount: 8,
    },
  ]
    .map((usageMetadata) => `data: ${JSON.stringify({ candidates: [], usageMetadata })}\r\n\r\n`)
    .join("");
  const answer = () => new Response(ANSWER, { headers: { "content-type": "text/event-stream" } });
  const refusal = (reason: string) =>
    Response.json(
      { error: { code: 400, message: "no", status: "INVALID_ARGUMENT", details: [{ reason }] } },
      { status: 400 },
    );
  const failures = async (h: Harness) =>
    (
      await db
        .select({ failures: modelProviderCredentials.refreshFailureCount })
        .from(modelProviderCredentials)
        .where(eq(modelProviderCredentials.id, h.credentialId))
    )[0]!.failures;

  it("calls the preset's real model with the platform's key, and nothing of the caller's address", async () => {
    const h = await googleHarness();
    const calls = mockGoogle(answer);
    const res = await generate(h, {
      query: "?key=AIza-caller&alt=json&fields=candidates",
      body: { model: "models/other" },
      headers: { "x-goog-api-key": "AIza-caller" },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ANSWER);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      `https://api.example.com/v1beta/models/${BACKING}:streamGenerateContent?alt=sse`,
    );
    expect(calls[0]!.headers.get("x-goog-api-key")).toBe("AIza-upstream");
    expect(calls[0]!.body).toEqual({ contents: CONTENTS });

    const ledger = () => db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId));
    await waitForRow(ledger);
    const rows = await ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      api: "google-generative-ai",
      model: h.presetId,
      realModel: BACKING,
      inputTokens: 70,
      outputTokens: 20,
      cacheReadTokens: 30,
    });
    // 70 × 5/1M + 20 × 15/1M
    expect(rows[0]!.costUsd).toBeCloseTo(0.00065, 8);
  });

  it("reads a preset id that needs encoding, as a client builds its URL", async () => {
    const preset = "house/fast 100%";
    const modelId = `${BACKING}-fast`;
    // Only a system preset's id can need encoding, and an admission module, when one is
    // loaded, refuses a system key to a call made for no run.
    resetModules();
    initSystemModelProviderKeys([
      {
        id: "system-google-key",
        providerId: GOOGLE_GATEWAY,
        baseUrlOverride: "https://api.example.com/v1beta",
        apiKey: "AIza-system",
        models: [{ id: preset, modelId, label: "House fast" }],
      },
    ]);
    try {
      const h = await googleHarness();
      const calls = mockGoogle(answer);
      const { baseUrl, id } = llmProxyClientTarget("http://localhost", {
        id: preset,
        modelId,
        apiShape: "google-generative-ai",
      })!;
      const res = await app.request(`${baseUrl}/models/${id}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: authHeaders(h),
        body: JSON.stringify({ contents: CONTENTS }),
      });
      expect(res.status).toBe(200);
      await res.text();
      expect(calls.map(({ url }) => url)).toEqual([
        `https://api.example.com/v1beta/models/${modelId}:streamGenerateContent?alt=sse`,
      ]);
    } finally {
      initSystemModelProviderKeys([]);
      await restoreDiscoveredModules();
    }
  });

  it("counts Google's 400 for a refused key as a refusal of the credential, and no other 400", async () => {
    const h = await googleHarness();
    mockGoogle(() => refusal("API_KEY_INVALID"));
    const refused = await generate(h);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("API_KEY_INVALID");
    expect(await failures(h)).toBe(1);

    mockGoogle(() => refusal("INVALID_PROMPT"));
    expect((await generate(h)).status).toBe(400);
    expect(await failures(h)).toBe(1);
  });

  it("serves no other method of Google's API", async () => {
    const h = await googleHarness();
    const calls = mockGoogle(answer);
    for (const method of ["generateContent", "countTokens", "streamGenerateContentX"]) {
      expect({ method, status: (await generate(h, { method })).status }).toEqual({
        method,
        status: 404,
      });
    }
    expect(calls).toHaveLength(0);
  });
});

describe("POST /api/llm-proxy/openai-responses/v1/responses", () => {
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  it("forwards to /v1/responses and meters the streamed response.completed usage", async () => {
    const h = await buildHarness({
      providerId: RESPONSES_GATEWAY,
      apiShape: "openai-responses",
      baseUrl: "https://api.openai.test/v1",
      modelId: "gpt-5.1",
    });

    let captured: { url: string; headers: Headers; bodyBytes: Uint8Array } | null = null;
    const frame = (type: string, rest: Record<string, unknown>) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`;
    const sseBody =
      frame("response.created", {
        response: { id: "resp_1", model: "gpt-5.1", status: "in_progress", usage: null },
      }) +
      frame("response.output_text.delta", { item_id: "msg_1", delta: "ok" }) +
      frame("response.completed", {
        response: {
          id: "resp_1",
          model: "gpt-5.1",
          status: "completed",
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 30 },
            output_tokens: 42,
            output_tokens_details: { reasoning_tokens: 12 },
            total_tokens: 142,
          },
        },
      });

    mockUpstream(async (input, init) => {
      captured = {
        url: typeof input === "string" ? input : (input as URL).toString(),
        headers: new Headers(init?.headers as Record<string, string>),
        bodyBytes: init?.body as Uint8Array,
      };
      return new Response(sseBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const res = await app.request("/api/llm-proxy/openai-responses/v1/responses", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, input: "hi", stream: true }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(sseBody);
    expect(captured).not.toBeNull();
    expect(captured!.url).toBe("https://api.openai.test/v1/responses");
    expect(captured!.headers.get("authorization")).toBe("Bearer sk-upstream-42");
    const forwardedBody = JSON.parse(new TextDecoder().decode(captured!.bodyBytes));
    // Model substituted, `store` forced off; no chat-completions `stream_options`.
    expect(forwardedBody).toEqual({
      model: "gpt-5.1",
      input: "hi",
      stream: true,
      store: false,
    });

    const row = await waitForRow(() =>
      db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId)).limit(1),
    );
    expect(row.api).toBe("openai-responses");
    expect(row.inputTokens).toBe(70);
    expect(row.outputTokens).toBe(42);
    expect(row.cacheReadTokens).toBe(30);
    // cost = 70×5/1M + 42×15/1M = 0.00035 + 0.00063
    expect(row.costUsd).toBeCloseTo(0.00098, 6);
  });
});

describe("POST /api/llm-proxy/openai-responses/v1/responses — unmetered features", () => {
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  it("refuses background mode with 400 naming the field, before any upstream call", async () => {
    const h = await buildHarness({ apiShape: "openai-responses", modelId: "gpt-5.1" });
    let upstreamCalls = 0;
    mockUpstream(async () => {
      upstreamCalls++;
      return new Response("{}", { status: 200 });
    });

    const res = await app.request("/api/llm-proxy/openai-responses/v1/responses", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, input: "hi", background: true }),
    });

    expect(res.status).toBe(400);
    const problem = (await res.json()) as { code: string; param?: string };
    expect(problem.code).toBe("invalid_request");
    expect(problem.param).toBe("background");
    expect(upstreamCalls).toBe(0);
    expect(await db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId))).toEqual([]);
  });
});

// CRIT-07 — `X-Run-Id` is caller-supplied and feeds `llm_usage.run_id` →
// `computeRunSpend` → `runs.cost`. Pre-fix the header was persisted verbatim,
// so any principal holding `llm-proxy:call` could inflate the cost of ANY run
// whose id it knew — including another tenant's. The fix validates the run
// against the principal's org + space BEFORE the upstream call.
describe("POST /api/llm-proxy/* — X-Run-Id run-attribution guard (CRIT-07)", () => {
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  /** Seed an agent package + run inside the given (org, space). */
  async function seedRunIn(orgId: string, spaceId: string): Promise<string> {
    const pkg = await seedPackage({ orgId });
    const run = await seedRun({ packageId: pkg.id, orgId, spaceId });
    return run.id;
  }

  async function callWithRunId(
    h: Harness,
    runId: string,
    extra: Record<string, string> = {},
  ): Promise<Response> {
    return app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h, { "X-Run-Id": runId, ...extra }),
      body: JSON.stringify({
        model: h.presetId,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
  }

  it("404s an X-Run-Id of another tenant's run — same status/shape as a nonexistent id, no upstream call, no usage row", async () => {
    const h = await buildHarness();
    // Victim tenant with a real run the attacker knows the id of.
    const victim = await createTestContext({ orgSlug: "crit07-victim" });
    const victimRunId = await seedRunIn(victim.orgId, victim.defaultSpaceId);

    let upstreamHit = false;
    mockUpstream(async () => {
      upstreamHit = true;
      return new Response("must not be reached", { status: 599 });
    });

    const crossTenant = await callWithRunId(h, victimRunId);
    expect(crossTenant.status).toBe(404);

    // No existence oracle: a run id that exists in another org and a run id
    // that exists nowhere must be indistinguishable to the caller.
    const nonexistent = await callWithRunId(h, "run_00000000000000ff");
    expect(nonexistent.status).toBe(404);
    const crossBody = (await crossTenant.json()) as Record<string, unknown>;
    const missingBody = (await nonexistent.json()) as Record<string, unknown>;
    expect(crossBody.status).toBe(missingBody.status);
    expect(crossBody.title).toBe(missingBody.title);
    expect(Object.keys(crossBody).sort()).toEqual(Object.keys(missingBody).sort());

    // Rejected before the upstream call — no forwarding, no metering.
    expect(upstreamHit).toBe(false);
    const usageRows = await db.select().from(llmUsage);
    expect(usageRows).toHaveLength(0);
  });

  it("404s an X-Run-Id of a run in ANOTHER space of the key's own org, and mints no usage row", async () => {
    const h = await buildHarness();
    // Same org, different space — API keys are space-bound, so the
    // space boundary must hold even inside the key's own tenant.
    const otherSpace = await seedSpace({ orgId: h.ctx.orgId, name: "CRIT07 Other Space" });
    const foreignSpaceRunId = await seedRunIn(h.ctx.orgId, otherSpace.id);

    let upstreamHit = false;
    mockUpstream(async () => {
      upstreamHit = true;
      return new Response("must not be reached", { status: 599 });
    });

    const res = await callWithRunId(h, foreignSpaceRunId);
    expect(res.status).toBe(404);
    expect(upstreamHit).toBe(false);
    const usageRows = await db.select().from(llmUsage);
    expect(usageRows).toHaveLength(0);
  });

  it("accepts an X-Run-Id of a run in the key's own space and pins the usage row to it", async () => {
    const h = await buildHarness();
    const ownRunId = await seedRunIn(h.ctx.orgId, h.ctx.defaultSpaceId);

    mockUpstream(
      async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl_run",
            choices: [{ message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 11, completion_tokens: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const res = await callWithRunId(h, ownRunId);
    expect(res.status).toBe(200);

    const [row] = await db.select().from(llmUsage).where(eq(llmUsage.runId, ownRunId));
    expect(row).toBeDefined();
    expect(row!.orgId).toBe(h.ctx.orgId);
    expect(row!.inputTokens).toBe(11);
    // Attribution stamping (unified metering): the run path pins run_id and
    // stamps credential_source from the resolved model (an org-owned preset →
    // "org"), and NEVER carries a chat session id (a proxy row is single-context).
    expect(row!.credentialSource).toBe("org");
    expect(row!.chatSessionId).toBeNull();
  });

  it("takes, for an end-user the key names, an X-Run-Id of that end-user's run alone", async () => {
    const h = await buildHarness();
    const inSpace = { orgId: h.ctx.orgId, spaceId: h.ctx.defaultSpaceId };
    const [endUser, other] = [await seedEndUser(inSpace), await seedEndUser(inSpace)];
    const pkg = await seedPackage({ orgId: h.ctx.orgId });
    const runOf = async (by: { userId?: string; endUserId?: string }) =>
      (await seedRun({ packageId: pkg.id, ...inSpace, ...by })).id;
    const own = await runOf({ endUserId: endUser.id });
    const theirs = [await runOf({ endUserId: other.id }), await runOf({ userId: h.ctx.user.id })];
    let upstreamCalls = 0;
    mockUpstream(async () => {
      upstreamCalls += 1;
      return Response.json({
        id: "chatcmpl_run",
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 11, completion_tokens: 3 },
      });
    });
    const asEndUser = (runId: string) => callWithRunId(h, runId, { "Appstrate-User": endUser.id });

    for (const runId of theirs) expect((await asEndUser(runId)).status).toBe(403);
    expect(upstreamCalls).toBe(0);
    expect((await asEndUser(own)).status).toBe(200);
    // The control: naming no end-user, the key bills any run of its space.
    for (const runId of theirs) expect((await callWithRunId(h, runId)).status).toBe(200);
    await drainProxyMetering(5_000);
    const billed = await db.select({ runId: llmUsage.runId }).from(llmUsage);
    expect(billed.map((row) => row.runId!).sort()).toEqual([own, ...theirs].sort());
  });
});

// Model aliases (issue #727, Threat A): the gateway is a user-reachable
// inference path. When the preset is an alias, the upstream echoes the REAL id
// in its response `model` field (and may name it in error prose) — the gateway
// must rewrite it back to the alias before the body (and the cache) leave the
// server, so a caller never learns the backing.
describe("POST /api/llm-proxy/* — model-alias swap", () => {
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  it("rewrites the echoed real id back to the alias in a non-stream JSON response", async () => {
    const h = await buildHarness({ aliased: true, modelId: "deepseek-chat-SECRET" });
    let forwardedModel = "";

    mockUpstream(async (_input, init) => {
      forwardedModel = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)).model;
      // Upstream echoes the real id back, both as the field and in content.
      return new Response(
        JSON.stringify({
          id: "chatcmpl_x",
          model: "deepseek-chat-SECRET",
          choices: [{ message: { role: "assistant", content: "I am deepseek-chat-SECRET" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    // The request was forwarded with the REAL id; the response carries the ALIAS.
    expect(forwardedModel).toBe("deepseek-chat-SECRET");
    const json = JSON.parse(text);
    expect(json.model).toBe(h.presetId);
    // Field swapped; content mention left intact (exact-value match, not blind replace).
    expect(json.choices[0].message.content).toBe("I am deepseek-chat-SECRET");

    // The ledger keeps the real backing privately (admin/billing only).
    const row = await waitForRow(() =>
      db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId)).limit(1),
    );
    expect(row.model).toBe(h.presetId);
    expect(row.realModel).toBe("deepseek-chat-SECRET");
  });

  it("rewrites the echoed real id back to the alias in every SSE frame", async () => {
    // A gateway: its connections serve an id outside any catalog.
    const h = await buildHarness({
      providerId: "anthropic-compatible",
      apiShape: "anthropic-messages",
      baseUrl: "https://api.anthropic.test",
      modelId: "deepseek-chat-SECRET",
      upstreamKey: "sk-ant-42",
      aliased: true,
    });
    const sseBody =
      `event: message_start\n` +
      `data: {"type":"message_start","message":{"id":"m","model":"deepseek-chat-SECRET","usage":{"input_tokens":10,"output_tokens":1}}}\n\n` +
      `event: message_delta\n` +
      `data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n` +
      `event: message_stop\n` +
      `data: {"type":"message_stop"}\n\n`;
    mockUpstream(
      async () =>
        new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    const res = await app.request("/api/llm-proxy/anthropic-messages/v1/messages", {
      method: "POST",
      headers: authHeaders(h, { "anthropic-version": "2024-10-01" }),
      body: JSON.stringify({
        model: h.presetId,
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    const echoed = await res.text();
    expect(echoed).not.toContain("deepseek-chat-SECRET");
    expect(echoed).toContain(`"model":"${h.presetId}"`);
  });

  it("replaces an upstream error body with the synthetic envelope (never forwarded)", async () => {
    // Error bodies are free-form prose that can name the backing anywhere, so
    // for an alias they are synthesized (whitelist by construction), never
    // forwarded-and-scrubbed: nothing of the upstream prose may survive.
    const h = await buildHarness({ aliased: true, modelId: "deepseek-chat-SECRET" });
    mockUpstream(
      async () =>
        new Response(
          JSON.stringify({ error: { message: "The model `deepseek-chat-SECRET` is overloaded" } }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
    );

    const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
      method: "POST",
      headers: authHeaders(h),
      body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
    });

    // Status preserved for caller retry/backoff; body is the neutral envelope.
    expect(res.status).toBe(429);
    const text = await res.text();
    expect(text).toContain(h.presetId);
    expect(text).toContain("Upstream model error");
    expect(text).not.toContain("deepseek-chat-SECRET");
    expect(text).not.toContain("overloaded");
  });

  describe("the status `Proxy-Status` discloses", () => {
    /** Calls a preset whose provider answers `status` with `body`, and collects the statuses logged. */
    async function callUpstreamAnswering(aliased: boolean, status: number, body: string) {
      const h = await buildHarness({ aliased });
      mockUpstream(
        async () => new Response(body, { status, headers: { "content-type": "application/json" } }),
      );
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const res = await app.request("/api/llm-proxy/openai-completions/v1/chat/completions", {
          method: "POST",
          headers: authHeaders(h),
          body: JSON.stringify({ model: h.presetId, messages: [{ role: "user", content: "hi" }] }),
        });
        const loggedStatuses = warn.mock.calls
          .filter(([message]) => String(message).startsWith("llm-proxy: "))
          .map(([, fields]) => (fields as { status?: number }).status);
        return { res, loggedStatuses };
      } finally {
        warn.mockRestore();
      }
    }

    const refusal = JSON.stringify({ error: { message: "Overloaded" } });

    it.each([
      ["a vendor's own overload code", 529, refusal, 502],
      ["an edge's own code", 520, refusal, 502],
      ["a permanent code only some providers use", 422, refusal, 400],
      ["a refused key", 401, refusal, 401],
      ["a 2xx that is not JSON", 200, "<html>", 502],
      ["a 2xx that carries an error", 200, refusal, 502],
    ])("is the response's own under an alias: %s (%i)", async (_, sent, body, disclosed) => {
      const { res, loggedStatuses } = await callUpstreamAnswering(true, sent, body);
      expect(res.status).toBe(disclosed);
      expect(res.headers.get("proxy-status")).toBe(`appstrate; received-status=${disclosed}`);
      // Still the provider's refusal, not the caller's key being refused.
      expect(isRelayedResponse(res.headers)).toBe(true);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(loggedStatuses).toEqual([sent]);
    });

    it("is the provider's without an alias", async () => {
      const { res } = await callUpstreamAnswering(false, 529, refusal);
      expect(res.status).toBe(529);
      expect(res.headers.get("proxy-status")).toBe("appstrate; received-status=529");
    });
  });
});

// Personal model credentials (#1875): a user's own key serves an UNBOUND org model
// of its family; a model bound to an organization credential is served by that
// credential whoever calls; an unbound model the caller holds no key for is refused
// before any upstream call. `proxyLlmCall` takes the principal directly, so each
// credential path is driven without minting a JWT per user.
describe("POST /api/llm-proxy/* — personal model credentials", () => {
  /** A run's payment as the run router passes it: the payer the run recorded, and its launch credential. */
  const runPayment = (runCredentialId: string | null, payerUserId: string | null) => ({
    payerUserId,
    runCredentialId,
  });

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });
  afterEach(() => restoreFetch());

  /** An openai API key of the configuration; `owner` null = the organization's. */
  async function addKey(
    ctx: TestContext,
    configId: string,
    owner: string | null,
    apiKey: string,
    createdAt?: Date,
  ): Promise<string> {
    const row = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      configId,
      providerId: "openai",
      ownerUserId: owner,
      label: apiKey,
      apiKey,
      createdBy: ctx.user.id,
      createdAt,
    });
    return row.id;
  }

  /**
   * An org with one openai configuration provided by members, holding one model (`presetId`)
   * and a personal key held by the org's user.
   */
  async function buildPersonalHarness(): Promise<{
    ctx: TestContext;
    configId: string;
    presetId: string;
    personalCredentialId: string;
  }> {
    const ctx = await createTestContext({ orgSlug: "personalkeys" });
    const configId = await seedModelConfigFor(ctx.orgId, "openai", null, "members");
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId,
      label: "Preset",
      modelId: "gpt-4o-2024-08-06",
      enabled: true,
    });
    const personalCredentialId = await addKey(ctx, configId, ctx.user.id, "sk-personal");
    return { ctx, configId, presetId: model.id, personalCredentialId };
  }

  /** The same model in a configuration provided by the organization, served by an organization key. */
  async function buildOrganizationHarness(): Promise<{
    ctx: TestContext;
    configId: string;
    presetId: string;
    orgCredentialId: string;
  }> {
    const ctx = await createTestContext({ orgSlug: "orgkeys" });
    const configId = await seedModelConfigFor(ctx.orgId, "openai");
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId,
      label: "Preset",
      modelId: "gpt-4o-2024-08-06",
      enabled: true,
    });
    const orgCredentialId = await addKey(ctx, configId, null, "sk-org");
    return { ctx, configId, presetId: model.id, orgCredentialId };
  }

  /**
   * Proxy one call (non-streaming unless `options.stream`) as `principal`, paid by
   * `payerUserId` (the public route's `requestPayerUserId(c)`, or the payer a run recorded),
   * served by a run's launch credential when `runCredentialId` is set. Returns the reply and
   * the keys the upstream saw, `authorization` being the last one.
   */
  async function proxyAs(
    principal: LlmProxyPrincipal,
    presetId: string,
    payment: { payerUserId: string | null; runCredentialId?: string | null },
    onUpstream: (
      authorization: string | null,
      body: Record<string, unknown>,
    ) => Response | void | Promise<Response | void> = () => {},
    options: { stream?: boolean; beforeUpstream?: () => Promise<void> } = {},
  ): Promise<{
    status: number;
    authorization: string | null;
    called: Array<string | null>;
    headers: Headers;
    body: string;
  }> {
    const called: Array<string | null> = [];
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      const authorization = new Headers(init?.headers as Record<string, string>).get(
        "authorization",
      );
      called.push(authorization);
      const sent = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      const reply = await onUpstream(authorization, sent);
      if (reply) return reply;
      return new Response(
        JSON.stringify({ id: "resp_personal", usage: { input_tokens: 11, output_tokens: 3 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const response = await proxyLlmCall({
      adapter: openaiResponsesAdapter,
      principal,
      ...payment,
      runId: null,
      chatSessionId: null,
      presetId,
      requestId: `req_personal_${crypto.randomUUID()}`,
      incomingHeaders: new Headers(),
      rawBody: new TextEncoder().encode(
        JSON.stringify({ model: presetId, input: "hi", stream: options.stream }),
      ),
      maxRequestBytes: 10_000,
      fetchImpl,
      beforeUpstream: options.beforeUpstream,
    });
    const body = await response.text();
    return {
      status: response.status,
      authorization: called.at(-1) ?? null,
      called,
      headers: response.headers,
      body,
    };
  }

  const userPrincipal = (ctx: TestContext) =>
    ({ kind: "jwt_user", userId: ctx.user.id, orgId: ctx.orgId }) as const;

  it("a jwt_user's personal key serves a model of a configuration with no org connection, and the ledger reads it as the payer's own spend", async () => {
    const h = await buildPersonalHarness();

    const result = await proxyAs(userPrincipal(h.ctx), h.presetId, { payerUserId: h.ctx.user.id });

    expect(result.status).toBe(200);
    expect(result.authorization).toBe("Bearer sk-personal");
    const [row] = await db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId));
    // A personal key is the payer's own, so the row reads as their spend, attributed to them.
    expect(row!.credentialSource).toBe("user");
    expect(row!.payerUserId).toBe(h.ctx.user.id);
  });

  it("on a configuration provided by members, a member with no key of their own is refused, never served by another's", async () => {
    const h = await buildPersonalHarness();

    const mine = await proxyAs(userPrincipal(h.ctx), h.presetId, { payerUserId: h.ctx.user.id });
    expect(mine.authorization).toBe("Bearer sk-personal");

    const bob = await memberContext(h.ctx, "member");
    await expect(
      proxyAs(userPrincipal(bob), h.presetId, { payerUserId: bob.user.id }),
    ).rejects.toMatchObject({ status: 409, code: "model_credential_required" });
  });

  it("on a configuration provided by the organization, a jwt_user is served by the organization key", async () => {
    const h = await buildOrganizationHarness();
    const result = await proxyAs(userPrincipal(h.ctx), h.presetId, { payerUserId: h.ctx.user.id });
    expect(result.authorization).toBe("Bearer sk-org");
  });

  it("an api_key principal never spends its user's personal key: a configuration provided by members refuses it", async () => {
    const h = await buildPersonalHarness();
    const key = await seedApiKey({
      orgId: h.ctx.orgId,
      spaceId: h.ctx.defaultSpaceId,
      createdBy: h.ctx.user.id,
      scopes: ["llm-proxy:call"],
    });
    const principal = {
      kind: "api_key",
      apiKeyId: key.id,
      orgId: h.ctx.orgId,
      userId: h.ctx.user.id,
    } as const;

    let upstreamCalls = 0;
    await expect(
      proxyAs(principal, h.presetId, { payerUserId: null }, () => {
        upstreamCalls++;
      }),
    ).rejects.toMatchObject({ status: 409, code: "model_credential_required" });
    expect(upstreamCalls).toBe(0);
  });

  it("a run serves the credential it launched with: the personal key, or the organization's", async () => {
    const h = await buildPersonalHarness();
    const run = { kind: "run", orgId: h.ctx.orgId } as const;
    const personal = await proxyAs(
      run,
      h.presetId,
      runPayment(h.personalCredentialId, h.ctx.user.id),
    );
    expect(personal.authorization).toBe("Bearer sk-personal");

    const o = await buildOrganizationHarness();
    const orgRun = { kind: "run", orgId: o.ctx.orgId } as const;
    const org = await proxyAs(orgRun, o.presetId, runPayment(o.orgCredentialId, null));
    expect(org.authorization).toBe("Bearer sk-org");
  });

  it("refuses a run whose recorded payer is not the owner of the personal credential it launched on", async () => {
    const h = await buildPersonalHarness();
    const bob = await memberContext(h.ctx, "member");

    let upstreamCalls = 0;
    await expect(
      proxyAs(
        { kind: "run", orgId: h.ctx.orgId },
        h.presetId,
        runPayment(h.personalCredentialId, bob.user.id),
        () => {
          upstreamCalls++;
        },
      ),
    ).rejects.toBeInstanceOf(LlmProxyUnsupportedModelError);
    expect(upstreamCalls).toBe(0);
    expect(await db.select().from(llmUsage)).toHaveLength(0);
  });

  it("a run keeps its launch credential after its payer adds a key", async () => {
    const h = await buildPersonalHarness();
    const run = { kind: "run", orgId: h.ctx.orgId } as const;
    const launched = runPayment(h.personalCredentialId, h.ctx.user.id);
    expect((await proxyAs(run, h.presetId, launched)).authorization).toBe("Bearer sk-personal");

    // The payer adds a key that ranks ahead of the launch one (oldest first within a rank).
    await addKey(h.ctx, h.configId, h.ctx.user.id, "sk-added-later", new Date("2020-01-01"));
    clearResolvedModelCache();

    expect((await proxyAs(run, h.presetId, launched)).authorization).toBe("Bearer sk-personal");
    // The payer's own public call now sees the new key: the run's launch credential is what kept it.
    const publicCall = await proxyAs(userPrincipal(h.ctx), h.presetId, {
      payerUserId: h.ctx.user.id,
    });
    expect(publicCall.authorization).toBe("Bearer sk-added-later");
  });

  describe("an exhausted quota", () => {
    /** Ranks a second key after the first, whatever the clock's resolution. */
    const LATER = new Date("2099-01-01");
    const FIRST = "Bearer sk-org";
    const SECOND = "Bearer sk-org-2";
    const MODEL = "gpt-4o-2024-08-06";
    /** A code whose limit is the called model's: it is remembered under the provider's own id. */
    const exhausted = () =>
      Response.json({ error: { message: "Exhausted", code: "quota_exceeded" } }, { status: 429 });
    const refusing =
      (...keys: string[]) =>
      (authorization: string | null) =>
        keys.includes(authorization ?? "") ? exhausted() : undefined;

    /** An organization whose model two keys serve, called with no payer. */
    async function twoKeys() {
      const h = await buildOrganizationHarness();
      await addKey(h.ctx, h.configId, null, "sk-org-2", LATER);
      const call = (
        onUpstream?: Parameters<typeof proxyAs>[3],
        options?: Parameters<typeof proxyAs>[4],
      ) => proxyAs(userPrincipal(h.ctx), h.presetId, { payerUserId: null }, onUpstream, options);
      return { ...h, call };
    }

    const insufficientQuota = () =>
      Response.json(
        { error: { message: "You exceeded your current quota", code: "insufficient_quota" } },
        { status: 429 },
      );
    for (const [what, refusal] of [
      ["insufficient_quota", insufficientQuota],
      ["a 402", () => new Response("Payment required", { status: 402 })],
    ] as const) {
      for (const stream of [false, true]) {
        it(`${what}: the same ${stream ? "streaming" : "non-streaming"} call is served by the next key`, async () => {
          const h = await twoKeys();
          const run = { kind: "run", orgId: h.ctx.orgId } as const;
          const bodies: unknown[] = [];
          let admissions = 0;
          const answer =
            `data: {"type":"response.completed","response":{"usage":` +
            `{"input_tokens":11,"output_tokens":3}}}\n\n`;

          const reply = await proxyAs(
            run,
            h.presetId,
            runPayment(h.orgCredentialId, null),
            (authorization, body) => {
              bodies.push(body);
              if (authorization === FIRST) return refusal();
              if (!stream) return;
              return new Response(answer, { headers: { "content-type": "text/event-stream" } });
            },
            {
              stream,
              beforeUpstream: async () => {
                admissions++;
              },
            },
          );

          expect(reply.status).toBe(200);
          expect(reply.body).toContain('"input_tokens":11');
          expect(reply.called).toEqual([FIRST, SECOND]);
          expect(bodies[0]).toMatchObject({ model: MODEL, input: "hi" });
          expect(bodies[1]).toEqual(bodies[0]);
          expect(admissions).toBe(1);
          await drainProxyMetering(2_000);
          // The refusal writes no row, as any provider error.
          const rows = await db.select().from(llmUsage).where(eq(llmUsage.orgId, h.ctx.orgId));
          expect(rows.map((row) => [row.inputTokens, row.outputTokens])).toEqual([[11, 3]]);
        });
      }
    }

    it("relays the last key's refusal whole when every key is exhausted, each called once", async () => {
      const h = await twoKeys();
      const refusal = (authorization: string | null) =>
        Response.json(
          { error: { message: `No credit on ${authorization}`, code: "insufficient_quota" } },
          { status: 429, headers: { "retry-after": "7200", "x-request-id": `${authorization}` } },
        );

      const reply = await h.call(refusal);

      expect(reply.called).toEqual([FIRST, SECOND]);
      expect(reply.status).toBe(429);
      expect(reply.headers.get("retry-after")).toBe("7200");
      expect(reply.headers.get("x-request-id")).toBe(SECOND);
      expect(reply.body).toBe(await refusal(SECOND).text());
      expect(await db.select().from(llmUsage)).toHaveLength(0);
    });

    it("releases the refusal it does not relay", async () => {
      const h = await twoKeys();
      let released = false;
      const reply = await h.call((authorization) => {
        if (authorization !== FIRST) return;
        // Past what is read of an error, and never closed by the provider.
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new Uint8Array(80 * 1024)),
          cancel: () => {
            released = true;
          },
        });
        return new Response(body, { status: 402 });
      });

      expect(reply.called).toEqual([FIRST, SECOND]);
      expect(released).toBe(true);
    });

    it("sends a transient 429 to no other key", async () => {
      const h = await twoKeys();
      const throttled = () =>
        Response.json(
          { error: { code: "rate_limit_exceeded" } },
          { status: 429, headers: { "retry-after": "20" } },
        );

      expect(await h.call(throttled)).toMatchObject({ status: 429, called: [FIRST] });
      expect(await h.call()).toMatchObject({ status: 200, called: [FIRST] });

      // Nor back to one known exhausted.
      await h.call(refusing(FIRST));
      expect(await h.call(throttled)).toMatchObject({ status: 429, called: [SECOND] });
    });

    it("tries the key known exhausted once, when the one that took over is exhausted too", async () => {
      const h = await twoKeys();
      await h.call(refusing(FIRST));

      expect(await h.call(refusing(FIRST, SECOND))).toMatchObject({
        status: 429,
        called: [SECOND, FIRST],
      });
    });

    it("calls a single key once", async () => {
      const h = await buildOrganizationHarness();
      const reply = await proxyAs(
        userPrincipal(h.ctx),
        h.presetId,
        { payerUserId: null },
        insufficientQuota,
      );
      expect(reply).toMatchObject({ status: 429, called: [FIRST] });
    });

    it("starts at the first key when every one is known exhausted, and keeps it once it answers", async () => {
      const h = await twoKeys();
      await h.call(refusing(FIRST, SECOND));

      expect(await h.call()).toMatchObject({ status: 200, called: [FIRST] });
      const connection = { orgId: h.ctx.orgId, credentialId: h.orgCredentialId };
      // Lifted without holding the answer back.
      while (isSetAside(await readQuotaSetAside(connection), MODEL)) {
        await Bun.sleep(5);
      }
      expect((await h.call()).called).toEqual([FIRST]);
    });

    it("leaves a key replaced during the call in service, and calls it with its new secret", async () => {
      const h = await twoKeys();
      const connection = { orgId: h.ctx.orgId, credentialId: h.orgCredentialId };
      const admin = {
        orgId: h.ctx.orgId,
        userId: null,
        readsOrg: true,
        writesOrg: true,
        deletesOrg: true,
        connects: true,
        createsConfigs: true,
      };
      const reply = await h.call(async (authorization) => {
        if (authorization !== FIRST) return;
        await updateModelProviderCredential(admin, h.orgCredentialId, { apiKey: "sk-org-new" });
        return insufficientQuota();
      });

      expect(await readQuotaSetAside(connection)).toEqual({ models: {} });
      expect(reply).toMatchObject({ status: 200, called: [FIRST, "Bearer sk-org-new"] });
      expect((await h.call()).called).toEqual(["Bearer sk-org-new"]);
    });

    it("calls a replaced key with its new secret when this process had not heard of the change", async () => {
      const h = await twoKeys();
      // Resolves the model here, with the old secret; another process then replaces it.
      await h.call();
      await db
        .update(modelProviderCredentials)
        .set({
          credentialsEncrypted: encryptCredentials({ kind: "api_key", apiKey: "sk-org-new" }),
        })
        .where(eq(modelProviderCredentials.id, h.orgCredentialId));

      expect(await h.call(refusing(FIRST))).toMatchObject({
        status: 200,
        called: [FIRST, "Bearer sk-org-new"],
      });
    });

    it("reaches the key that comes after two connections holding the same exhausted one", async () => {
      const h = await buildOrganizationHarness();
      await addKey(h.ctx, h.configId, null, "sk-org", LATER);
      await addKey(h.ctx, h.configId, null, "sk-org-3", new Date(+LATER + 1_000));

      const payment = { payerUserId: null };
      expect(
        await proxyAs(userPrincipal(h.ctx), h.presetId, payment, refusing(FIRST)),
      ).toMatchObject({ status: 200, called: [FIRST, FIRST, "Bearer sk-org-3"] });
    });

    it("is served by the next key when this process had not heard of the set-aside", async () => {
      const h = await twoKeys();
      // Resolves the model here, to the first key; another process then sets that key aside.
      await h.call();
      const cache = await getCache();
      await cache.set(
        `quota-set-aside:${h.ctx.orgId}:${h.orgCredentialId}`,
        JSON.stringify({ models: { [MODEL]: Date.now() + 3_600_000 } }),
        { ttlSeconds: 3_600 },
      );

      expect(await h.call(refusing(FIRST))).toMatchObject({
        status: 200,
        called: [FIRST, SECOND],
      });
    });

    describe("told in a 200 reply", () => {
      const sse = (...events: unknown[]) =>
        new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      const created = {
        type: "response.created",
        response: { status: "in_progress", error: null },
      };
      const failed = (code: string) => ({
        type: "response.failed",
        response: { status: "failed", error: { code, message: "No." }, usage: null },
      });
      const only = (reply: () => Response) => (authorization: string | null) =>
        authorization === FIRST ? reply() : undefined;

      for (const [what, stream, reply] of [
        ["a response.failed event", true, () => sse(created, failed("insufficient_quota"))],
        [
          "an error event",
          true,
          () => sse(created, { type: "error", code: "insufficient_quota", message: "No." }),
        ],
        [
          "a failed JSON response",
          false,
          () => Response.json({ status: "failed", error: { code: "insufficient_quota" } }),
        ],
      ] as const) {
        it(`${what} is relayed, and the next call goes to the next key`, async () => {
          const h = await twoKeys();
          expect(await h.call(only(reply), { stream })).toMatchObject({
            status: 200,
            called: [FIRST],
            body: await reply().text(),
          });
          await drainProxyMetering(2_000);

          expect((await h.call()).called).toEqual([SECOND]);
        });
      }

      it("lifts a set-aside when the stream ends without an error, and only then", async () => {
        const h = await twoKeys();
        await h.call(refusing(FIRST, SECOND));
        const connection = { orgId: h.ctx.orgId, credentialId: h.orgCredentialId };
        const setAside = async () => isSetAside(await readQuotaSetAside(connection), MODEL);

        for (const event of [
          failed("insufficient_quota"),
          failed("server_error"),
          { error: "insufficient_quota" },
        ]) {
          await h.call(
            only(() => sse(created, event)),
            { stream: true },
          );
          await drainProxyMetering(2_000);
          expect(await setAside()).toBe(true);
        }

        const usage = { input_tokens: 11, output_tokens: 3 };
        const completed = { type: "response.completed", response: { error: null, usage } };
        await h.call(
          only(() => sse(created, completed)),
          { stream: true },
        );
        const deadline = Date.now() + 2_000;
        while ((await setAside()) && Date.now() < deadline) await Bun.sleep(5);
        expect(await setAside()).toBe(false);
      });
    });

    it("answers what the next key answers, a failure to reach it included", async () => {
      const h = await twoKeys();
      await expect(
        h.call((authorization) => {
          if (authorization === FIRST) return exhausted();
          throw new Error("connection reset");
        }),
      ).rejects.toMatchObject({ status: 502, code: "upstream_unreachable" });
    });

    it("relays the refusal when the model can no longer be resolved", async () => {
      const h = await twoKeys();
      const reply = await h.call(async () => {
        await db.update(orgModels).set({ enabled: false }).where(eq(orgModels.id, h.presetId));
        return exhausted();
      });
      expect(reply).toMatchObject({ status: 429, called: [FIRST] });
      expect(reply.body).toBe(await exhausted().text());
    });

    it("keeps a run on the personal key it launched with, and never spends another member's", async () => {
      const h = await buildPersonalHarness();
      await addKey(h.ctx, h.configId, h.ctx.user.id, "sk-personal-2", LATER);
      const bob = await memberContext(h.ctx, "member");
      await addKey(h.ctx, h.configId, bob.user.id, "sk-bob");
      const run = { kind: "run", orgId: h.ctx.orgId } as const;
      const launched = runPayment(h.personalCredentialId, h.ctx.user.id);

      expect(await proxyAs(run, h.presetId, launched, exhausted)).toMatchObject({
        status: 429,
        called: ["Bearer sk-personal"],
      });
      expect((await proxyAs(run, h.presetId, launched)).called).toEqual(["Bearer sk-personal"]);
      // The payer's own public call has their second key, and nobody else's.
      const publicCall = await proxyAs(
        userPrincipal(h.ctx),
        h.presetId,
        { payerUserId: h.ctx.user.id },
        exhausted,
      );
      expect(publicCall.called.toSorted()).toEqual(["Bearer sk-personal", "Bearer sk-personal-2"]);
    });

    it("stays with the payer the call was admitted for", async () => {
      const h = await buildPersonalHarness();
      const reply = await proxyAs(
        userPrincipal(h.ctx),
        h.presetId,
        { payerUserId: h.ctx.user.id },
        async () => {
          // An administrator turns the configuration over to the organization meanwhile.
          await db
            .update(modelConfigs)
            .set({ providedBy: "organization" })
            .where(eq(modelConfigs.id, h.configId));
          await addKey(h.ctx, h.configId, null, "sk-org");
          return exhausted();
        },
      );
      expect(reply).toMatchObject({ status: 429, called: ["Bearer sk-personal"] });
      // Control: the next call, admitted for the organization, goes to its key.
      const next = await proxyAs(userPrincipal(h.ctx), h.presetId, {
        payerUserId: h.ctx.user.id,
      });
      expect(next.called).toEqual([FIRST]);
    });
  });

  it("a run whose personal credential was deleted is refused, never served by another member's key nor by its payer's new one", async () => {
    const h = await buildPersonalHarness();
    const run = { kind: "run", orgId: h.ctx.orgId } as const;
    const bob = await memberContext(h.ctx, "member");
    await addKey(h.ctx, h.configId, bob.user.id, "sk-bob");
    // The run launched on the payer's personal key; the deletion nulls `runs.model_credential_id`.
    await db
      .delete(modelProviderCredentials)
      .where(eq(modelProviderCredentials.id, h.personalCredentialId));
    clearResolvedModelCache();

    let upstreamCalls = 0;
    await expect(
      proxyAs(run, h.presetId, runPayment(null, h.ctx.user.id), () => {
        upstreamCalls++;
      }),
    ).rejects.toMatchObject({ status: 409, code: "model_credential_required" });
    expect(upstreamCalls).toBe(0);
    expect(await db.select().from(llmUsage)).toHaveLength(0);

    // A run with no launch credential is served by the organization alone, which a
    // configuration provided by members never connects: its payer's new key does not serve it.
    await addKey(h.ctx, h.configId, h.ctx.user.id, "sk-new");
    clearResolvedModelCache();
    await expect(proxyAs(run, h.presetId, runPayment(null, h.ctx.user.id))).rejects.toMatchObject({
      status: 409,
      code: "model_credential_required",
    });
  });

  it("refuses a model when the payer's only personal connection is a subscription, which the proxy never serves", async () => {
    const ctx = await createTestContext({ orgSlug: "proxysubscription" });
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId: await seedModelConfigFor(ctx.orgId, TEST_OAUTH_PROVIDER_ID, null, "members"),
      modelId: TEST_OAUTH_MODEL_ID,
    });
    const subscription = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      providerId: TEST_OAUTH_PROVIDER_ID,
      label: "Alice's subscription",
      ownerUserId: ctx.user.id,
    });
    // Control: outside the proxy the subscription does serve the model.
    expect((await loadModel(ctx.orgId, model.id, ctx.user.id))?.credentialId).toBe(subscription.id);

    let upstreamCalls = 0;
    await expect(
      proxyAs(userPrincipal(ctx), model.id, { payerUserId: ctx.user.id }, () => {
        upstreamCalls++;
      }),
    ).rejects.toMatchObject({ status: 409, code: "model_credential_required" });
    expect(upstreamCalls).toBe(0);
  });

  it("refuses a model no connection serves with 409 model_credential_required before any upstream call", async () => {
    const ctx = await createTestContext({ orgSlug: "unboundmodel" });
    const configId = await seedModelConfigFor(ctx.orgId, "openai");
    const model = await seedOrgModel({ orgId: ctx.orgId, configId, modelId: "gpt-4o-2024-08-06" });

    await expect(
      proxyAs(userPrincipal(ctx), model.id, { payerUserId: ctx.user.id }),
    ).rejects.toMatchObject({ status: 409, code: "model_credential_required" });
    expect(await db.select().from(llmUsage)).toHaveLength(0);
  });
});

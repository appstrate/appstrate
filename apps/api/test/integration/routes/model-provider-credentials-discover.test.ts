// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /api/model-provider-credentials/discover` — enumerate what an endpoint
 * serves before any credential exists, and prefill each id from the vendored
 * catalog.
 *
 * The invariants under test: the endpoint spends the supplied key on
 * `GET <base_url>/models` and on nothing else — once for a listing that fits in
 * one page, once more per page a paginated listing declares — never returns a
 * per-token cost, and never reads a subscription (OAuth) token. The harness
 * also validates every JSON body against the OpenAPI response schema, so these
 * tests gate the documented shape as well.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { auditEvents } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedModelConfigFor } from "../../helpers/seed.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { registerShapeGateway, seedTestModelProviders } from "../../helpers/model-providers.ts";
import { TEST_OAUTH_PROVIDER_ID } from "../../helpers/test-oauth-provider.ts";
import { registerModelProvider } from "../../../src/services/model-providers/registry.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";

const app = getTestApp();

/**
 * Synthetic API-key provider that refuses a base URL override. The baseline
 * seeds every module contribution with `baseUrlOverridable: true` so the
 * harness can point them at mock endpoints — so the real `openai` cannot pin
 * the rejection here.
 */
const PINNED_URL_PROVIDER = "test-discover-pinned-url";

/**
 * Synthetic api-key provider that declares a static model list. `modelDiscovery:
 * { mode: "static" }` is what keeps a credential off the listing path — no
 * shipped provider is in this shape today (both static providers are oauth2),
 * so only a synthetic one can pin that the gate reads the declaration and not
 * the auth mode.
 */
const STATIC_LIST_PROVIDER = "test-discover-static-list";

function registerPinnedUrlProvider(): void {
  try {
    registerModelProvider({
      providerId: PINNED_URL_PROVIDER,
      displayName: "Test Pinned URL",
      iconUrl: "openai",
      description: "Synthetic api-key provider whose base URL is not overridable.",
      apiShape: "openai-completions",
      defaultBaseUrl: "https://pinned.example.test/v1",
      baseUrlOverridable: false,
      authMode: "api_key",
      featuredModels: [],
    });
  } catch {
    // Already registered in this process — the registry rejects duplicates.
  }
  try {
    registerModelProvider({
      providerId: STATIC_LIST_PROVIDER,
      displayName: "Test Static List",
      iconUrl: "openai",
      description: "Synthetic api-key provider whose served set is declared, not enumerated.",
      apiShape: "openai-completions",
      defaultBaseUrl: "https://static.example.test/v1",
      baseUrlOverridable: true,
      authMode: "api_key",
      featuredModels: [],
      modelDiscovery: { mode: "static" },
    });
  } catch {
    // Already registered in this process — the registry rejects duplicates.
  }
}

/**
 * Stub endpoint, routed by the credential header each wire format sends —
 * `x-api-key` is the Anthropic listing, `Authorization: Bearer` the OpenAI
 * one, so both shapes answer on the one `/v1/models` path the platform builds
 * for them. A wrong key is a 401; `/bad/models` answers a body that is JSON
 * but carries no listing.
 */
/** Listing requests the stub served, per credential — pagination must not spend more than it needs. */
const listingRequests = new Map<string, number>();

function countRequest(key: string): void {
  listingRequests.set(key, (listingRequests.get(key) ?? 0) + 1);
}

/** Google's wire answers a refused key with a 400 and pages on a token; `seen` is what it was asked. */
const google = {
  seen: [] as Array<{ search: string; key: string | null; authorization: string | null }>,
  answer(req: Request): Response {
    const { search } = new URL(req.url);
    const key = req.headers.get("x-goog-api-key");
    this.seen.push({ search, key, authorization: req.headers.get("authorization") });
    if (key !== "good-key") {
      const reason = key === "bad-key" ? "API_KEY_INVALID" : "LOCATION_INVALID";
      return Response.json({ error: { code: 400, details: [{ reason }] } }, { status: 400 });
    }
    const supportedGenerationMethods = ["generateContent"];
    if (search !== "") {
      return Response.json({
        models: [{ name: "models/gemini-next", supportedGenerationMethods }],
        nextPageToken: "",
      });
    }
    return Response.json({
      models: [
        {
          name: "models/gemini-4-hydrogen",
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536,
          supportedGenerationMethods,
          thinking: true,
        },
      ],
      nextPageToken: "page/2=",
    });
  },
};

const stub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const { pathname, searchParams } = new URL(req.url);
    if (pathname === "/bad/models") {
      return Response.json({ nope: true });
    }
    if (pathname === "/v1beta/models") return google.answer(req);
    if (pathname === "/v1/models") {
      const anthropicKey = req.headers.get("x-api-key");
      if (anthropicKey !== null) {
        if (anthropicKey !== "good-key" && anthropicKey !== "paged-key") {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (anthropicKey === "good-key") {
          countRequest("anthropic");
          return Response.json({ data: [{ id: "claude-x", display_name: "Claude X" }] });
        }
        // The Anthropic listing pages at 20 entries: `has_more` + `last_id`,
        // spent as `after_id`. Two entries per page is the same protocol.
        countRequest("paged");
        const after = searchParams.get("after_id");
        if (after === null) {
          return Response.json({
            data: [{ id: "claude-a" }, { id: "claude-b" }],
            has_more: true,
            first_id: "claude-a",
            last_id: "claude-b",
          });
        }
        if (after === "claude-b") {
          return Response.json({
            data: [{ id: "claude-c" }],
            has_more: false,
            first_id: "claude-c",
            last_id: "claude-c",
          });
        }
        return Response.json({ data: [], has_more: false });
      }
      // A server that publishes per-entry capability fields (vLLM's
      // `max_model_len`), routed by its own key so the catalog-only case above
      // stays untouched.
      if (req.headers.get("authorization") === "Bearer hints-key") {
        return Response.json({
          data: [{ id: "local-llm", max_model_len: 32768 }, { id: "gpt-4o" }],
        });
      }
      if (req.headers.get("authorization") === "Bearer mixed-hints-key") {
        return Response.json({ data: [{ id: "gpt-4o", max_model_len: 8192 }] });
      }
      // An endpoint whose listing is WELL-FORMED and enormous: ~6 MB of valid
      // JSON, chunked so no `content-length` declares it. Parsing it would
      // succeed — only a byte budget on the read refuses it.
      if (req.headers.get("authorization") === "Bearer flood-key") {
        countRequest("flood");
        const encoder = new TextEncoder();
        const padding = "p".repeat(4_096);
        let sent = 0;
        let index = 0;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (sent === 0) {
                controller.enqueue(encoder.encode('{"data":['));
              }
              if (sent >= 6 * 1024 * 1024) {
                controller.enqueue(encoder.encode("]}"));
                controller.close();
                return;
              }
              const entry = encoder.encode(
                `${index === 0 ? "" : ","}{"id":"flood-${index}","note":"${padding}"}`,
              );
              index += 1;
              sent += entry.byteLength;
              controller.enqueue(entry);
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      // An endpoint whose cursor never ends — the page cap has to stop it.
      if (req.headers.get("authorization") === "Bearer endless-key") {
        countRequest("endless");
        const after = searchParams.get("after_id");
        const next = after === null ? 1 : Number(after.split("-")[1]) + 1;
        return Response.json({
          data: [{ id: `endless-${next}` }],
          has_more: true,
          last_id: `endless-${next}`,
        });
      }
      if (req.headers.get("authorization") !== "Bearer good-key") {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      countRequest("openai");
      return Response.json({ data: [{ id: "gpt-4o" }, { id: "qwen3:8b" }] });
    }
    return new Response("not found", { status: 404 });
  },
});

const GOOD_BASE_URL = `http://127.0.0.1:${stub.port}/v1`;
const BAD_BASE_URL = `http://127.0.0.1:${stub.port}/bad`;
// `anthropic-messages` appends `/v1/models` itself, so its base URL stops at
// the host.
const ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.port}`;

interface DiscoverModel {
  id: string;
  label: string | null;
  context_window: number | null;
  max_tokens: number | null;
  input: string[] | null;
  reasoning: boolean | null;
  source: "endpoint" | "catalog" | null;
  endpoint_capabilities: {
    context_window?: number;
    max_tokens?: number;
    input?: string[];
    reasoning?: boolean;
  };
}

interface DiscoverBody {
  outcome: string;
  models: DiscoverModel[];
  truncated: boolean;
  message: string | null;
}

async function discover(ctx: TestContext, body: unknown): Promise<Response> {
  return app.request("/api/model-provider-credentials/discover", {
    method: "POST",
    headers: authHeaders(ctx, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
}

/** A gateway configuration on `baseUrl`; returns its id. */
const createCustomConfig = (ctx: TestContext, baseUrl: string) =>
  seedModelConfigFor(ctx.orgId, "openai-compatible", baseUrl);

/** An organization connection of a gateway configuration on `baseUrl`. */
async function createCustomCredential(
  ctx: TestContext,
  baseUrl: string,
): Promise<{ id: string; configId: string }> {
  const configId = await createCustomConfig(ctx, baseUrl);
  const res = await app.request("/api/model-provider-credentials", {
    method: "POST",
    headers: authHeaders(ctx, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      label: "Custom endpoint",
      providerId: "openai-compatible",
      config_id: configId,
      api_key: "good-key",
    }),
  });
  expect(res.status).toBe(201);
  return { id: ((await res.json()) as { id: string }).id, configId };
}

describe("POST /api/model-provider-credentials/discover", () => {
  let ctx: TestContext;

  beforeAll(registerPinnedUrlProvider);
  afterAll(() => {
    stub.stop(true);
    // Restore the canonical baseline — `bun test` shares one process and the
    // registry rejects duplicate ids.
    seedTestModelProviders();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    registerPinnedUrlProvider();
    listingRequests.clear();
  });

  it("enumerates an inline endpoint and prefills catalog metadata", async () => {
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "good-key",
      base_url: GOOD_BASE_URL,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("ok");
    expect(body.message).toBeNull();
    expect(body.models.map((m) => m.id)).toEqual(["gpt-4o", "qwen3:8b"]);

    // One page, one request — and the caller is told the list is complete.
    expect(body.truncated).toBe(false);
    expect(listingRequests.get("openai")).toBe(1);

    // `gpt-4o` is a vendored id — the cross-catalog lookup describes it even
    // though `openai-compatible` has no catalog of its own.
    const known = body.models[0]!;
    expect(known.label).toBeString();
    expect(known.context_window).toBeGreaterThan(0);
    expect(known.input).toContain("text");

    expect(known.source).toBe("catalog");

    // `qwen3:8b` is in no catalog and the endpoint published nothing about it
    // — described as unknown, not guessed.
    expect(body.models[1]).toEqual({
      id: "qwen3:8b",
      label: null,
      context_window: null,
      max_tokens: null,
      input: null,
      reasoning: null,
      source: null,
      endpoint_capabilities: {},
    });

    // A price carried over from the vendor's catalog would land in the usage
    // ledger as fact — the endpoint must never emit one.
    expect(JSON.stringify(body)).not.toContain("cost");
  });

  it("reads the capability fields the listing publishes, per model", async () => {
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "hints-key",
      base_url: GOOD_BASE_URL,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("ok");

    // In no catalog, yet described — the endpoint published its own context
    // window and nothing else was requested to learn it.
    const local = body.models[0]!;
    expect(local.id).toBe("local-llm");
    expect(local.context_window).toBe(32768);
    expect(local.source).toBe("endpoint");
    expect(local.label).toBeNull();

    // The same listing describes nothing about `gpt-4o`, so the catalog still
    // does — the hint path must not blank out what was already known.
    const known = body.models[1]!;
    expect(known.id).toBe("gpt-4o");
    expect(known.context_window).toBeGreaterThan(0);
    expect(known.source).toBe("catalog");
  });

  it("adds a discovered model using only the endpoint's capabilities as overrides", async () => {
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "mixed-hints-key",
      base_url: GOOD_BASE_URL,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.models[0]).toMatchObject({
      id: "gpt-4o",
      context_window: 8192,
      source: "endpoint",
    });
    expect(body.models[0]!.max_tokens).toBeGreaterThan(8192);
    expect(body.models[0]!.endpoint_capabilities).toEqual({ context_window: 8192 });
    const { configId } = await createCustomCredential(ctx, GOOD_BASE_URL);

    const added = await app.request("/api/models", {
      method: "POST",
      headers: authHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify({ modelId: "gpt-4o", contextWindow: 8192, config_id: configId }),
    });
    expect(added.status).toBe(201);
    expect(await added.json()).toMatchObject({
      contextWindow: 8192,
      maxTokens: null,
      input: null,
      reasoning: null,
    });
  });

  it("enumerates an anthropic-messages endpoint over the Anthropic listing shape", async () => {
    const res = await discover(ctx, {
      providerId: "anthropic-compatible",
      api_key: "good-key",
      base_url: ANTHROPIC_BASE_URL,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("ok");
    expect(body.models.map((m) => m.id)).toEqual(["claude-x"]);
  });

  it("reports auth_failed with no models when the endpoint rejects the key", async () => {
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "wrong-key",
      base_url: GOOD_BASE_URL,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("auth_failed");
    expect(body.models).toEqual([]);
    expect(body.message).toBeString();
  });

  it("reports bad_response when the body carries no listing", async () => {
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "good-key",
      base_url: BAD_BASE_URL,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("bad_response");
    expect(body.models).toEqual([]);
  });

  it("enumerates an existing credential", async () => {
    const { id } = await createCustomCredential(ctx, GOOD_BASE_URL);

    const res = await discover(ctx, { credentialId: id });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("ok");
    expect(body.models.map((m) => m.id)).toEqual(["gpt-4o", "qwen3:8b"]);
  });

  it("returns 404 for an unknown credentialId", async () => {
    const res = await discover(ctx, {
      credentialId: "00000000-0000-0000-0000-000000000000",
    });
    expect(res.status).toBe(404);
  });

  it("refuses with 400 an OAuth provider (subscription tokens are never spent on enumeration), an unknown providerId, both forms at once and neither", async () => {
    const unknownId = "00000000-0000-0000-0000-000000000000";
    for (const body of [
      { providerId: TEST_OAUTH_PROVIDER_ID, api_key: "good-key" },
      { providerId: "not-a-provider", api_key: "good-key" },
      { credentialId: unknownId, providerId: "openai-compatible", api_key: "good-key" },
      {},
    ]) {
      expect((await discover(ctx, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("refuses the snake_case credential_id — the id keeps its camelCase name", async () => {
    const { id } = await createCustomCredential(ctx, GOOD_BASE_URL);
    await expectRejectedField(await discover(ctx, { credential_id: id }), "credential_id");
  });

  it("enumerates a draft key against a stored configuration's endpoint", async () => {
    const configId = await createCustomConfig(ctx, GOOD_BASE_URL);
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "good-key",
      config_id: configId,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.models.map((m) => m.id)).toEqual(["gpt-4o", "qwen3:8b"]);
  });

  it("refuses a draft whose provider does not fit the named configuration, and config_id with base_url", async () => {
    const configId = await createCustomConfig(ctx, GOOD_BASE_URL);
    const mismatch = await discover(ctx, {
      providerId: "anthropic-compatible",
      api_key: "good-key",
      config_id: configId,
    });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as { param?: string }).param).toBe("config_id");

    const both = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "good-key",
      config_id: configId,
      base_url: GOOD_BASE_URL,
    });
    expect(both.status).toBe(400);
    expect(listingRequests.size).toBe(0);
  });

  it("refuses a base_url on a provider that pins its base URL", async () => {
    const res = await discover(ctx, {
      providerId: PINNED_URL_PROVIDER,
      api_key: "good-key",
      base_url: GOOD_BASE_URL,
    });
    expect(res.status).toBe(400);
  });

  it("follows the listing cursor instead of returning a silently short first page", async () => {
    const res = await discover(ctx, {
      providerId: "anthropic-compatible",
      api_key: "paged-key",
      base_url: ANTHROPIC_BASE_URL,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("ok");
    // Page two exists only because `has_more` was followed — one fetch would
    // have reported success with `claude-c` missing.
    expect(body.models.map((m) => m.id)).toEqual(["claude-a", "claude-b", "claude-c"]);
    expect(body.truncated).toBe(false);
    // Two pages, two requests: the last page declares `has_more: false`, so
    // nothing is spent asking for a third.
    expect(listingRequests.get("paged")).toBe(2);
  });

  it("reports truncated when a cursor that never ends hits the page cap", async () => {
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "endless-key",
      base_url: GOOD_BASE_URL,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("ok");
    // Success, but declared short — the operator is not told this is the whole
    // list. The cap bounds the requests spent on one call.
    expect(body.truncated).toBe(true);
    expect(listingRequests.get("endless")).toBe(10);
    expect(body.models).toHaveLength(10);
  });

  it("refuses a listing whose body streams past the size budget", async () => {
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "flood-key",
      base_url: GOOD_BASE_URL,
    });

    // The endpoint never stops sending; the read stops it. Without a byte
    // budget the whole payload lands in the API process before it is parsed.
    expect(res.status).toBe(200);
    const body = (await res.json()) as DiscoverBody;
    expect(body.outcome).toBe("bad_response");
    expect(body.models).toEqual([]);
    expect(listingRequests.get("flood")).toBe(1);
  });

  it("refuses an api-key provider that declares a static model list", async () => {
    const res = await discover(ctx, {
      providerId: STATIC_LIST_PROVIDER,
      api_key: "good-key",
      base_url: GOOD_BASE_URL,
    });

    // The declaration is what gates enumeration, not the auth mode: this
    // provider authenticates with an api key and must still not be listed.
    expect(res.status).toBe(400);
    expect(listingRequests.get("openai")).toBeUndefined();
  });

  it("records the probe in the audit trail, without the key", async () => {
    const res = await discover(ctx, {
      providerId: "openai-compatible",
      api_key: "good-key",
      base_url: GOOD_BASE_URL,
    });
    expect(res.status).toBe(200);

    const rows = await db
      .select({
        action: auditEvents.action,
        resourceType: auditEvents.resourceType,
        resourceId: auditEvents.resourceId,
        after: auditEvents.after,
      })
      .from(auditEvents)
      .where(eq(auditEvents.action, "model_provider_credential.discovered"));
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.action).toBe("model_provider_credential.discovered");
    expect(row.resourceType).toBe("model_provider_credential");
    // No credential exists on the inline form — the trail still names the
    // endpoint that was reached and what came back.
    expect(row.resourceId).toBeNull();
    expect(row.after).toMatchObject({
      providerId: "openai-compatible",
      baseUrl: GOOD_BASE_URL,
      outcome: "ok",
      modelCount: 2,
      truncated: false,
    });
    expect(JSON.stringify(row.after)).not.toContain("good-key");
  });

  describe("on Google's wire", () => {
    const draft = (api_key: string) => ({
      providerId: "test-gateway-google",
      api_key,
      base_url: `http://127.0.0.1:${stub.port}/v1beta`,
    });

    beforeEach(() => {
      seedTestModelProviders();
      registerShapeGateway("test-gateway-google", "google-generative-ai");
      google.seen = [];
    });

    it("lists over every page, the key in its header alone", async () => {
      const body = (await (await discover(ctx, draft("good-key"))).json()) as DiscoverBody;
      expect(body).toMatchObject({ outcome: "ok", truncated: false });
      expect(body.models.map((m) => [m.id, m.endpoint_capabilities])).toEqual([
        ["gemini-4-hydrogen", { context_window: 1048576, max_tokens: 65536, reasoning: true }],
        ["gemini-next", {}],
      ]);
      const headers = { key: "good-key", authorization: null };
      expect(google.seen).toEqual([
        { search: "", ...headers },
        { search: "?pageToken=page%2F2%3D", ...headers },
      ]);
    });

    it.each([
      ["the key", "bad-key", "AUTH_FAILED", "auth_failed"],
      ["something else", "location-key", "PROVIDER_ERROR", "http_error"],
    ])("reads a 400 refusing %s", async (_what, key, tested, discovered) => {
      const test = await app.request("/api/model-provider-credentials/test", {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify(draft(key)),
      });
      expect(await test.json()).toMatchObject({ ok: false, error: tested, status: 400 });
      const listing = await discover(ctx, draft(key));
      expect(await listing.json()).toMatchObject({ outcome: discovered, models: [] });
    });
  });

  it("returns 401 without authentication", async () => {
    const res = await app.request("/api/model-provider-credentials/discover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "openai-compatible", api_key: "good-key" }),
    });
    expect(res.status).toBe(401);
  });
});

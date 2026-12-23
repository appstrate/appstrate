// SPDX-License-Identifier: Apache-2.0

/**
 * The `google` provider over the API: its key checked and its models listed on a local upstream
 * that answers as Google's does (a refused key is a 400), and a model of its offer bound.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";
import { registerModelProvider } from "../../../src/services/model-providers/registry.ts";

const app = getTestApp();
/** Google's wire on an endpoint the caller names: `google` itself pins its own. */
const LOOPBACK_PROVIDER = "test-google-loopback";

interface Seen {
  url: string;
  key: string | null;
  authorization: string | null;
}
let seen: Seen[] = [];

const googleError = (reason: string) =>
  Response.json(
    {
      error: {
        code: 400,
        message: "refused",
        status: "INVALID_ARGUMENT",
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }],
      },
    },
    { status: 400 },
  );

const PAGES: Record<string, unknown> = {
  "": {
    models: [
      {
        name: "models/gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
        supportedGenerationMethods: ["generateContent", "countTokens"],
        thinking: true,
      },
      { name: "models/gemini-embedding-2", supportedGenerationMethods: ["embedContent"] },
    ],
    nextPageToken: "page/2=",
  },
  "page/2=": {
    models: [{ name: "models/gemini-next", supportedGenerationMethods: ["generateContent"] }],
  },
};

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    const key = req.headers.get("x-goog-api-key");
    seen.push({ url: req.url, key, authorization: req.headers.get("authorization") });
    if (url.pathname !== "/v1beta/models") return new Response("not found", { status: 404 });
    if (key === "location-key") return googleError("LOCATION_INVALID");
    if (key !== "good-key") return googleError("API_KEY_INVALID");
    return Response.json(PAGES[url.searchParams.get("pageToken") ?? ""]);
  },
});
const BASE_URL = `http://127.0.0.1:${upstream.port}/v1beta`;

describe("the google provider", () => {
  let ctx: TestContext;

  beforeAll(() => {
    seedTestModelProviders();
    registerModelProvider({
      providerId: LOOPBACK_PROVIDER,
      displayName: "Test Google (loopback)",
      iconUrl: "google",
      apiShape: "google-generative-ai",
      defaultBaseUrl: BASE_URL,
      baseUrlOverridable: true,
      authMode: "api_key",
      featuredModels: [],
    });
  });
  afterAll(async () => {
    seedTestModelProviders();
    await upstream.stop(true);
  });
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    seen = [];
  });

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: authHeaders(ctx, { "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
  const onUpstream = (path: "test" | "discover", api_key: string) =>
    post(`/api/model-provider-credentials/${path}`, {
      providerId: LOOPBACK_PROVIDER,
      api_key,
      base_url: BASE_URL,
    });

  it("accepts a valid key, sent in its header alone", async () => {
    const res = await onUpstream("test", "good-key");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: 200 });
    expect(seen).toEqual([{ url: `${BASE_URL}/models`, key: "good-key", authorization: null }]);
  });

  it.each([
    ["the key", "bad-key", "AUTH_FAILED", "auth_failed"],
    ["something else", "location-key", "PROVIDER_ERROR", "http_error"],
  ])("on a 400 refusing %s", async (_what, key, tested, discovered) => {
    const test = await onUpstream("test", key);
    expect(await test.json()).toMatchObject({ ok: false, error: tested, status: 400 });

    const listing = await onUpstream("discover", key);
    expect(listing.status).toBe(200);
    expect(await listing.json()).toMatchObject({ outcome: discovered, models: [] });
  });

  it("lists the models generateContent serves, over every page", async () => {
    const res = await onUpstream("discover", "good-key");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      outcome: string;
      truncated: boolean;
      models: Array<{ id: string; endpoint_capabilities: unknown }>;
    };
    expect(body.outcome).toBe("ok");
    expect(body.truncated).toBe(false);
    expect(body.models.map(({ id, endpoint_capabilities }) => [id, endpoint_capabilities])).toEqual(
      [
        ["gemini-4-hydrogen", { context_window: 1048576, max_tokens: 65536, reasoning: true }],
        ["gemini-next", {}],
      ],
    );
    expect(seen.map(({ url }) => url)).toEqual([
      `${BASE_URL}/models`,
      `${BASE_URL}/models?pageToken=page%2F2%3D`,
    ]);
  });

  /** A saved Google key's configuration, under which models are bound. */
  const connect = async (): Promise<string> => {
    const connection = await post("/api/model-provider-credentials", {
      label: "Gemini",
      providerId: "google",
      api_key: "good-key",
    });
    expect(connection.status).toBe(201);
    return ((await connection.json()) as { config_id: string }).config_id;
  };

  // Google lists its Deep Research agents among its models, and serves them through another API.
  it("neither offers nor binds a deep-research id", async () => {
    const id = "deep-research-preview-04-2026";
    const registry = await app.request("/api/model-provider-credentials/registry", {
      headers: authHeaders(ctx),
    });
    const { data } = (await registry.json()) as {
      data: Array<{ providerId: string; models: Array<{ id: string }> }>;
    };
    const offered = data.find((p) => p.providerId === "google")!.models.map((m) => m.id);
    expect(offered).toContain("gemini-robotics-er-2-preview");
    expect(offered).not.toContain(id);

    const refused = await post("/api/models", { modelId: id, config_id: await connect() });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "model_not_offered" });
  });

  it("binds a model of the offer, with its reasoning levels and price", async () => {
    const config_id = await connect();
    const created = await post("/api/models", { modelId: "gemini-4-hydrogen", config_id });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const listed = await app.request("/api/models", { headers: authHeaders(ctx) });
    const { data } = (await listed.json()) as { data: Array<Record<string, unknown>> };
    const model = data.find((row) => row.id === id)!;
    expect(model).toMatchObject({
      providerId: "google",
      provider_name: "Google Gemini",
      apiShape: "google-generative-ai",
      pi_provider: "google",
      reasoning: true,
    });
    const { generation, cost } = model as {
      generation: { reasoning: { levels: Record<string, string> } };
      cost: Record<string, number>;
    };
    const levels = Object.entries(generation.reasoning.levels);
    expect(levels.filter(([, on]) => on === "supported").map(([level]) => level)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(cost.input).toBeGreaterThan(0);
    expect(cost.output).toBeGreaterThan(cost.input!);
    expect(seen).toEqual([]);
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's default model is chosen through two doors, `PUT /api/models/default` and the
 * `default_model_id` of `POST /api/models/apply`. A real MCP instance token re-entering through
 * `invoke_operation` is refused both on the endpoint pinned to a space, where it still applies a
 * choice naming no default, and writes through both on the organization's endpoint.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { organizations } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { getDbRow } from "../../../../../test/helpers/assertions.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import {
  authHeaders,
  createTestContext,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import { invokeOperation, mintMcpInstanceToken } from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { seedModelConfigFor, seedOrgModelProviderKey } from "../../../../../test/helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

let ctx: TestContext;
let token: string;
let configId: string;
/** The two models of the configuration, by `modelId`; `alpha` is the default. */
let model: Record<"alpha" | "beta", string>;

const defaultOf = async () =>
  (await getDbRow(organizations, eq(organizations.id, ctx.orgId))).defaultModelId;

beforeEach(async () => {
  await truncateAll();
  await flushRedis();
  ctx = await createTestContext({ orgSlug: "acme" });
  token = await mintMcpInstanceToken(app, ctx);
  configId = await seedModelConfigFor(
    ctx.orgId,
    "openai-compatible",
    "https://gateway.example.test/v1",
  );
  await seedOrgModelProviderKey({ orgId: ctx.orgId, providerId: "openai-compatible", configId });
  const seeded = await app.request("/api/models/apply", {
    method: "POST",
    headers: authHeaders(ctx, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      config_id: configId,
      add: [{ modelId: "alpha" }, { modelId: "beta" }],
      default_model_id: "alpha",
    }),
  });
  expect(seeded.status, await seeded.clone().text()).toBe(200);
  const { models } = (await seeded.json()) as { models: { id: string; modelId: string }[] };
  model = Object.fromEntries(models.map((m) => [m.modelId, m.id])) as typeof model;
});

describe("the organization's default model through an MCP instance token", () => {
  it("is written on the organization's endpoint and refused on the one pinned to a space", async () => {
    const orgWide = `/api/mcp/o/${ctx.orgId}`;
    const pinned = `${orgWide}/s/${ctx.defaultSpaceId}`;
    const doors = (endpoint: string) => ({
      apply: () =>
        invokeOperation(app, endpoint, token, {
          operation_id: "applyModelChoice",
          body: { config_id: configId, default_model_id: "beta" },
        }),
      put: (modelId: string) =>
        invokeOperation(app, endpoint, token, {
          operation_id: "setDefaultModel",
          body: { modelId },
        }),
    });

    for (const refused of [await doors(pinned).apply(), await doors(pinned).put(model.beta)]) {
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    }
    expect(await defaultOf()).toBe(model.alpha);
    // CONTROL: the pinned endpoint still applies a choice that names no default.
    const added = await invokeOperation(app, pinned, token, {
      operation_id: "applyModelChoice",
      body: { config_id: configId, add: [{ modelId: "gamma" }] },
    });
    expect(added.status, JSON.stringify(added.body)).toBe(200);

    const applied = await doors(orgWide).apply();
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(await defaultOf()).toBe(model.beta);
    const put = await doors(orgWide).put(model.alpha);
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await defaultOf()).toBe(model.alpha);
  });
});

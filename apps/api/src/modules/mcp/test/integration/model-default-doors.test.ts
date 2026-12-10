// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's default model has two doors, `PUT /api/models/default` and the
 * `default_model_id` of `POST /api/models/apply`. A real MCP instance token re-entering through
 * `invoke_operation` is refused both on the endpoint pinned to a space and writes both on the
 * organization's endpoint.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { organizations } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import { createTestContext, type TestContext } from "../../../../../test/helpers/auth.ts";
import {
  MCP_ACCEPT,
  mintMcpInstanceToken,
  type JsonRpcEnvelope,
} from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { seedModelConfigFor, seedOrgModelProviderKey } from "../../../../../test/helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

let ctx: TestContext;
let token: string;
let configId: string;

const defaultOf = async () =>
  (
    await db
      .select({ id: organizations.defaultModelId })
      .from(organizations)
      .where(eq(organizations.id, ctx.orgId))
  )[0]?.id ?? null;

async function invokeOn(endpoint: string, operationId: string, body: unknown) {
  const res = await app.request(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
      Accept: MCP_ACCEPT,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "invoke_operation", arguments: { operation_id: operationId, body } },
    }),
  });
  const envelope = (await res.json()) as JsonRpcEnvelope;
  const content = envelope.result?.content as Array<{ text: string }>;
  return JSON.parse(content[0]!.text) as { status: number; body: Record<string, unknown> };
}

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
});

describe("the organization's default model through an MCP instance token", () => {
  it("is written on the organization's endpoint and refused on the one pinned to a space", async () => {
    const orgWide = `/api/mcp/o/${ctx.orgId}`;
    const pinned = `${orgWide}/s/${ctx.defaultSpaceId}`;

    const added = await invokeOn(pinned, "applyModelChoice", {
      config_id: configId,
      add: [{ modelId: "alpha" }, { modelId: "beta" }],
    });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const first = await defaultOf();
    expect(first).not.toBeNull();

    const refused = await invokeOn(pinned, "applyModelChoice", {
      config_id: configId,
      default_model_id: "beta",
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    const put = await invokeOn(pinned, "setDefaultModel", { modelId: null });
    expect(put.status, JSON.stringify(put.body)).toBe(403);
    expect(await defaultOf()).toBe(first);

    const moved = await invokeOn(orgWide, "applyModelChoice", {
      config_id: configId,
      default_model_id: "beta",
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await defaultOf()).not.toBe(first);
  });
});

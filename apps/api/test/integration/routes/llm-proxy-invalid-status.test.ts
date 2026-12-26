// SPDX-License-Identifier: Apache-2.0

/**
 * A provider that answers with a status no HTTP response can carry (`999`), through the LLM proxy:
 * the caller gets a 502 with the provider's headers and body, and `Proxy-Status` keeps the status
 * the provider sent. Under an alias it gets the neutral envelope, and `Proxy-Status` says 502 too.
 * Either way the upstream-error log keeps the status the provider sent, and the model connection
 * that was called stays in service.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { llmUsage, modelProviderCredentials } from "@appstrate/db/schema";
import { logger } from "../../../src/lib/logger.ts";
import { readQuotaSetAside } from "../../../src/services/model-providers/quota-set-aside.ts";
import { getTestApp } from "../../helpers/app.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { startInvalidStatusUpstream } from "../../helpers/invalid-status-upstream.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { seedApiKey, seedOrgModel, seedOrgModelProviderKey } from "../../helpers/seed.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";

const REAL_MODEL = "guarded-model-SECRET";

describe("a provider status no HTTP response can carry, through the LLM proxy", () => {
  const upstream = startInvalidStatusUpstream();
  let restoreEgress: () => void;

  beforeAll(() => {
    seedTestModelProviders();
    restoreEgress = allowLoopbackOAuthEgress();
  });
  afterAll(() => {
    upstream.stop();
    restoreEgress();
  });
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
  });

  /** Calls a model served by the upstream, and reads what the call left behind. */
  async function call({ aliased = false, stream = false }) {
    const ctx = await createTestContext({ orgSlug: "guarded" });
    const { orgId } = ctx;
    const credential = await seedOrgModelProviderKey({
      orgId,
      apiShape: "openai-completions",
      baseUrl: `${upstream.origin}/v1`,
      apiKey: "sk-upstream",
    });
    const model = await seedOrgModel({
      orgId,
      configId: credential.configId!,
      modelId: REAL_MODEL,
      enabled: true,
      aliased,
    });
    const key = await seedApiKey({
      orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["llm-proxy:call"],
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const res = await getTestApp().request(
        "/api/llm-proxy/openai-completions/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key.rawKey}`,
            "X-Org-Id": orgId,
            "X-Space-Id": ctx.defaultSpaceId,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: model.id,
            stream,
            messages: [{ role: "user", content: "hi" }],
          }),
        },
      );
      const [connection] = await db
        .select({ failures: modelProviderCredentials.refreshFailureCount })
        .from(modelProviderCredentials)
        .where(eq(modelProviderCredentials.id, credential.id));
      return {
        res,
        presetId: model.id,
        left: {
          loggedStatuses: warn.mock.calls
            .filter(([message]) => String(message).startsWith("llm-proxy: upstream error"))
            .map(([, fields]) => (fields as { status: number }).status),
          connectionFailures: connection!.failures,
          setAside: await readQuotaSetAside({ orgId, credentialId: credential.id }),
          usage: await db.select().from(llmUsage).where(eq(llmUsage.orgId, orgId)),
        },
      };
    } finally {
      warn.mockRestore();
    }
  }

  const untouched = {
    loggedStatuses: [999],
    connectionFailures: 0,
    setAside: { models: {} },
    usage: [],
  };

  it.each([
    ["a non-streaming call", false],
    ["a streaming call", true],
  ])("relays it as a 502 with the provider's headers and body, for %s", async (_, stream) => {
    const { res, left } = await call({ stream });
    expect(res.status).toBe(502);
    expect(res.headers.get("x-why")).toBe("bot");
    expect(await res.text()).toBe("no");
    expect(res.headers.get("proxy-status")).toBe("appstrate; received-status=999");
    expect(left).toEqual(untouched);
  });

  it("answers the alias envelope as a 502 for an aliased model", async () => {
    const { res, presetId, left } = await call({ aliased: true });
    expect(res.status).toBe(502);
    expect(res.headers.get("x-why")).toBeNull();
    expect(await res.json()).toEqual({
      type: "error",
      error: {
        type: "upstream_error",
        message: "Upstream model error (status 502)",
        model: presetId,
        code: 502,
      },
    });
    expect(res.headers.get("proxy-status")).toBe("appstrate; received-status=502");
    expect(left).toEqual(untouched);
  });
});

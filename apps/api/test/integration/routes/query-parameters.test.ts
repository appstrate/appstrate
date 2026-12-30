// SPDX-License-Identifier: Apache-2.0

/**
 * A query parameter a list does not know is a 400 `invalid_request` naming it, whichever list
 * reads it: a misspelled filter never reads as a list that was narrowed.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedPackage, seedRun, seedSchedule } from "../../helpers/seed.ts";

const app = getTestApp();

interface Seeded {
  agentId: string;
  runId: string;
  scheduleId: string;
}

/** `[path, a query it answers 200 to]`. */
const LISTS: Array<(ctx: TestContext, seeded: Seeded) => [string, string]> = [
  () => ["/api/runs", "limit=5&exchange_id=run_1"],
  (ctx) => [`/api/orgs/${ctx.orgId}/runs`, "limit=5&exchange_id=run_1"],
  (ctx) => [`/api/orgs/${ctx.orgId}/runs/summary`, "exchange_id=run_1"],
  (_, { agentId }) => [`/api/agents/${agentId}/runs`, "limit=5&exchange_id=run_1"],
  (_, { scheduleId }) => [`/api/schedules/${scheduleId}/runs`, "limit=5&exchange_id=run_1"],
  (_, { runId }) => [`/api/runs/${runId}/transcript`, "limit=5&after=0&tool_call_id=call_1"],
  (_, { runId }) => [`/api/runs/${runId}/progress`, ""],
  () => ["/api/files", "limit=5"],
  (ctx) => [`/api/orgs/${ctx.orgId}/files`, "limit=5"],
  () => ["/api/integrations/calls", "limit=5"],
  (ctx) => [`/api/orgs/${ctx.orgId}/integrations/calls`, "limit=5"],
  () => ["/api/model-provider-credentials/registry", "fields=displayName&limit=1&offset=0"],
  () => ["/api/me/integration-pins", "agent_package_id=@acme/none"],
  (ctx) => [`/api/spaces/${ctx.defaultSpaceId}/packages`, "type=agent"],
  () => ["/api/webhooks", "all=true"],
  () => ["/api/models/openrouter", "q=claude"],
];

const realFetch = globalThis.fetch;

describe("an unknown query parameter", () => {
  let ctx: TestContext;
  let seeded: Seeded;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "query-parameters" });
    const agent = await seedPackage({ orgId: ctx.orgId });
    const run = await seedRun({
      packageId: agent.id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success",
    });
    const schedule = await seedSchedule({
      packageId: agent.id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });
    seeded = { agentId: agent.id, runId: run.id, scheduleId: schedule.id };
    // The OpenRouter search reads its catalog live.
    globalThis.fetch = (async () => Response.json({ data: [] })) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("is refused by name on every list, which still answers its own", async () => {
    for (const list of LISTS) {
      const [path, query] = list(ctx, seeded);
      const answered = await app.request(`${path}?${query}`, { headers: authHeaders(ctx) });
      expect([path, answered.status]).toEqual([path, 200]);

      const refused = await app.request(`${path}?${query}&toolCallId=x`, {
        headers: authHeaders(ctx),
      });
      expect([path, refused.status]).toEqual([path, 400]);
      expect(await refused.json()).toMatchObject({ code: "invalid_request", param: "toolCallId" });
    }
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /api/runs/remote` runs the agent on the caller's machine, whose network the platform does
 * not control. An instance that restricts sandbox egress to integrations
 * (`SANDBOX_EGRESS=integrations`) refuses it before creating anything.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { _resetCacheForTesting } from "@appstrate/env";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedPublishedVersion } from "../../helpers/seed.ts";
import { assertDbCount } from "../../helpers/assertions.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";

const app = getTestApp();

const PACKAGE_ID = "@egress-remote/agent";
const VERSION = "1.0.0";

describe("POST /api/runs/remote — sandbox egress restricted to integrations", () => {
  let ctx: TestContext;
  const previous = process.env.SANDBOX_EGRESS;

  function setEgress(value: string | undefined) {
    if (value === undefined) delete process.env.SANDBOX_EGRESS;
    else process.env.SANDBOX_EGRESS = value;
    _resetCacheForTesting();
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "egress-remote" });
    await seedPackage({
      orgId: ctx.orgId,
      id: PACKAGE_ID,
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      draftManifest: {
        name: PACKAGE_ID,
        display_name: "Remote Agent",
        version: VERSION,
        type: "agent",
        description: "Test agent",
        schema_version: "0.1",
        author: "tester",
        timeout: 300,
        dependencies: { skills: {}, integrations: {} },
      },
      draftContent: "Prompt.",
    });
    await seedPublishedVersion(PACKAGE_ID, VERSION);
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, PACKAGE_ID);
  });

  afterEach(() => setEgress(previous));

  function launch() {
    return app.request("/api/runs/remote", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        source: { kind: "registry", packageId: PACKAGE_ID, stage: "published", spec: VERSION },
        spaceId: ctx.defaultSpaceId,
        input: {},
      }),
    });
  }

  it("refuses the run with 409 sandbox_egress_unenforceable and creates nothing", async () => {
    setEgress("integrations");
    const res = await launch();
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const problem = (await res.json()) as { code: string; detail: string };
    expect(problem.code).toBe("sandbox_egress_unenforceable");
    expect(problem.detail).toContain("SANDBOX_EGRESS=integrations");
    await assertDbCount(runs, eq(runs.orgId, ctx.orgId), 0);
  });

  it("creates the run when sandbox egress is open", async () => {
    setEgress("open");
    const res = await launch();
    expect(res.status).toBe(201);
    await assertDbCount(runs, eq(runs.orgId, ctx.orgId), 1);
  });
});

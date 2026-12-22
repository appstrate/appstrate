// SPDX-License-Identifier: Apache-2.0

/** The sizes `runs.run_size` holds (`runs_run_size_valid`), spelled out rather than read from the enum. */

import { beforeEach, describe, expect, it } from "bun:test";
import { truncateAll } from "../../helpers/db.ts";
import { expectDbViolation } from "../../helpers/assertions.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedRun } from "../../helpers/seed.ts";

const AGENT = "@runsize/agent";

describe("runs — run_size", () => {
  let ctx: TestContext;
  const run = (runSize: string | null) =>
    seedRun({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      runSize: runSize as "s" | null,
    });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "runsize" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
  });

  it.each([null, "s", "m", "l", "xl"])("accepts %p", async (size) => {
    expect((await run(size)).runSize).toBe(size as "s" | null);
  });

  it.each(["", "S", "xxl"])("refuses %p", async (size) => {
    await expectDbViolation(run(size), /runs_run_size_valid/);
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /api/runs/remote` runs the agent on the caller's machine, whose network the platform does
 * not control. Under `SANDBOX_EGRESS=closed` an agent declaring an integration that runs in a
 * sandbox is refused before anything is created; one declaring none registers as usual.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { packages, runs } from "@appstrate/db/schema";
import { _resetCacheForTesting } from "@appstrate/env";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedPublishedVersion } from "../../helpers/seed.ts";
import { assertDbCount } from "../../helpers/assertions.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";

const app = getTestApp();

const SANDBOX = "@appstrate/sandbox";
const PLAIN = "@egress-remote/plain";
const SANDBOXED = "@egress-remote/sandboxed";
const VERSION = "1.0.0";

const sandboxDependency = {
  dependencies: { skills: {}, integrations: { [SANDBOX]: "^1.0.0" } },
  integrations_configuration: { [SANDBOX]: { required: true } },
};

function agentManifest(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    display_name: "Remote Agent",
    version: VERSION,
    type: "agent",
    description: "Test agent",
    schema_version: "0.1",
    author: "tester",
    timeout: 300,
    dependencies: { skills: {}, integrations: {} },
    ...extra,
  };
}

describe("POST /api/runs/remote under the sandbox's network ceiling", () => {
  let ctx: TestContext;
  let restoreSystem: () => void;
  const previous = process.env.SANDBOX_EGRESS;

  function setEgress(value: string | undefined) {
    if (value === undefined) delete process.env.SANDBOX_EGRESS;
    else process.env.SANDBOX_EGRESS = value;
    _resetCacheForTesting();
  }

  async function seedAgent(id: string, extra: Record<string, unknown> = {}) {
    await seedPackage({
      orgId: ctx.orgId,
      id,
      homeSpaceId: ctx.defaultSpaceId,
      type: "agent",
      draftManifest: agentManifest(id, extra),
      draftContent: "Prompt.",
    });
    await seedPublishedVersion(id, VERSION);
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "egress-remote" });
    restoreSystem = await installRuntimeBoundSystemPackages();
    await seedAgent(PLAIN);
    await seedAgent(SANDBOXED, sandboxDependency);
  });

  afterEach(() => {
    setEgress(previous);
    restoreSystem();
  });

  function launch(source: Record<string, unknown>) {
    return app.request("/api/runs/remote", {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        "Content-Type": "application/json",
        ...RUNNER_PROTOCOL_HEADERS,
      },
      body: JSON.stringify({ source, spaceId: ctx.defaultSpaceId, input: {} }),
    });
  }
  const registry = (packageId: string) => ({
    kind: "registry",
    packageId,
    stage: "published",
    spec: VERSION,
  });

  async function expectRefused(res: Response) {
    expect(res.status, await res.clone().text()).toBe(409);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const problem = (await res.json()) as { code: string; detail: string };
    expect(problem.code).toBe("sandbox_egress_unenforceable");
    expect(problem.detail).toContain("SANDBOX_EGRESS=closed");
    await assertDbCount(runs, eq(runs.orgId, ctx.orgId), 0);
    expect(await db.select().from(packages).where(eq(packages.ephemeral, true))).toEqual([]);
  }

  it("refuses a cataloged agent that declares @appstrate/sandbox under closed", async () => {
    setEgress("closed");
    await expectRefused(await launch(registry(SANDBOXED)));
  });

  it("refuses an inline agent that declares @appstrate/sandbox under closed, with no shadow", async () => {
    setEgress("closed");
    await expectRefused(
      await launch({
        kind: "inline",
        manifest: agentManifest("@inline/r-ignored", sandboxDependency),
        prompt: "Prompt.",
      }),
    );
  });

  it("registers an agent with no local integration under closed", async () => {
    setEgress("closed");
    const res = await launch(registry(PLAIN));
    expect(res.status, await res.clone().text()).toBe(201);
    await assertDbCount(runs, eq(runs.orgId, ctx.orgId), 1);
  });

  it("registers the sandbox agent under open", async () => {
    setEgress("open");
    const res = await launch(registry(SANDBOXED));
    expect(res.status, await res.clone().text()).toBe(201);
    await assertDbCount(runs, eq(runs.orgId, ctx.orgId), 1);
  });
});

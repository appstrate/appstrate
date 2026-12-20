// SPDX-License-Identifier: Apache-2.0

/**
 * `@appstrate/sandbox` is part of the run (`isPartOfRun`): active in every space with no placement
 * row and not switchable per space, so an agent requiring it launches wherever it runs, without the
 * `409 integration_not_active` a catalog integration nobody activated answers.
 *
 * On an instance with no sandbox backend, the launch is judged on the local integrations the run
 * CARRIES after the connection cascade (bound, or needing no connection, and active in the space),
 * at every door: agent run, inline run, schedule write, and the readiness read that mirrors them.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { _resetCacheForTesting } from "@appstrate/env";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  inlineAgentManifest,
  seedConnectionTestIntegration,
  seedDefaultOrgModel,
  seedIntegrationConnection,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { useFakeSandboxBackend, type FakeSandbox } from "../../helpers/fake-sandbox.ts";
import { listRuntimeBoundSystemIntegrationIds } from "../../../src/services/system-packages.ts";
import { activatePackage, deactivatePackage } from "../../../src/services/space-packages.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { seedAgent, seedSchedule } from "../../helpers/seed.ts";

const app = getTestApp();

/** The instance's sandbox backend for these launches: their agents declare a local integration. */
let fakeSandbox: FakeSandbox | undefined;
const SANDBOX = "@appstrate/sandbox";

let ctx: TestContext;
let restore: () => void;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "alpha" });
  restore = await installRuntimeBoundSystemPackages();
  fakeSandbox = useFakeSandboxBackend();
  await seedDefaultOrgModel(ctx);
});

afterEach(async () => {
  await waitForRunPipelineSettled();
  restore();
  fakeSandbox?.close();
});

const SANDBOX_MANIFEST = {
  dependencies: { integrations: { [SANDBOX]: "^1.0.0" } },
  integrations_configuration: { [SANDBOX]: { required: true } },
};

function launch() {
  return app.request("/api/runs/inline", {
    method: "POST",
    headers: {
      ...authHeaders(ctx),
      "X-Space-Id": ctx.defaultSpaceId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      manifest: {
        name: "@inline/ignored",
        display_name: "Sandbox agent",
        version: "0.0.0",
        type: "agent",
        schema_version: "0.3",
        dependencies: { integrations: { [SANDBOX]: "^1.0.0" } },
        integrations_configuration: { [SANDBOX]: { required: true } },
      },
      prompt: "list the workspace",
    }),
  });
}

describe("@appstrate/sandbox, part of the run", () => {
  it("is active without a placement row", () => {
    expect(listRuntimeBoundSystemIntegrationIds()).toContain(SANDBOX);
  });

  it("lets an agent requiring it launch in a space that never activated it", async () => {
    const res = await launch();
    expect(res.status, await res.clone().text()).toBe(201);
    const [run] = await db.select().from(runs);
    expect(Object.keys(run?.resolvedIntegrationVersions ?? {})).toContain(SANDBOX);
  });

  it("cannot be switched off in a space", async () => {
    await expect(
      deactivatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, SANDBOX),
    ).rejects.toThrow(/stays active in every space/);
  });
});

describe("on an instance with no sandbox backend", () => {
  const AGENT = "@alpha/sandboxed";

  beforeEach(async () => {
    _setSandboxBackendForTesting(null);
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: { name: AGENT, version: "0.1.0", type: "agent", ...SANDBOX_MANIFEST },
      draftContent: "List the workspace.",
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  });

  async function expectRefused(res: Response) {
    expect(res.status, await res.clone().text()).toBe(409);
    const body = (await res.json()) as { code: string; detail: string };
    expect(body.code).toBe("sandbox_backend_missing");
    expect(body.detail).toContain("SANDBOX_ADAPTER");
    // Refused before the run exists: no row, so nothing to flip and no credential read for it.
    expect(await db.select().from(runs)).toEqual([]);
  }

  it("refuses an inline run that needs a sandbox", async () => {
    await expectRefused(await launch());
  });

  it("refuses an agent run that needs a sandbox", async () => {
    await expectRefused(
      await app.request(`/api/agents/${AGENT}/run?version=draft`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ input: {} }),
      }),
    );
  });

  it("fails a schedule's fire visibly, starting nothing", async () => {
    const schedule = await seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      input: {},
      versionOverride: "draft",
    });

    await triggerScheduledRun(schedule.id);

    const [row] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
    expect(row?.status).toBe("failed");
    expect(JSON.stringify(row?.error)).toContain("SANDBOX_ADAPTER");
    expect(fakeSandbox!.starts).toEqual([]);
  });
});

describe("on an instance with no sandbox backend, the set the run carries decides", () => {
  const AGENT = "@alpha/carrier";
  const LOCAL = "@alpha/local-svc";

  beforeEach(async () => {
    _setSandboxBackendForTesting(null);
    await seedConnectionTestIntegration(ctx, LOCAL);
  });

  async function seedCarrier(integrations: Record<string, { tools?: string[]; required?: true }>) {
    const manifest = {
      name: AGENT,
      version: "0.1.0",
      type: "agent",
      dependencies: {
        integrations: Object.fromEntries(Object.keys(integrations).map((id) => [id, "^1.0.0"])),
      },
      integrations_configuration: integrations,
    };
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: manifest,
      draftContent: "Search for something.",
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  }

  const json = () => ({ ...authHeaders(ctx), "Content-Type": "application/json" });
  const runAgent = () =>
    app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: json(),
      body: JSON.stringify({}),
    });
  const runInline = (manifest: Record<string, unknown>) =>
    app.request("/api/runs/inline", {
      method: "POST",
      headers: { ...json(), "X-Space-Id": ctx.defaultSpaceId },
      body: JSON.stringify({ manifest, prompt: "Search for something." }),
    });
  const createSchedule = () =>
    app.request(`/api/agents/${AGENT}/schedules`, {
      method: "POST",
      headers: json(),
      body: JSON.stringify({
        name: "Nightly",
        cron_expression: "0 3 * * *",
        version_override: "draft",
      }),
    });
  async function readiness() {
    const res = await app.request(`/api/agents/${AGENT}/connection-readiness?version=draft`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      blocks_run: boolean;
      errors: Array<{ field: string; code: string }>;
    };
  }
  type Launched = { code?: string; warnings?: Array<{ field: string; code: string }> };
  async function expectStartedWithout(res: Response, warning: string) {
    expect(res.status, await res.clone().text()).toBe(201);
    const body = (await res.json()) as Launched;
    expect(body.warnings?.map((w) => [w.field, w.code])).toEqual([
      [`integrations.${LOCAL}`, warning],
    ]);
  }
  async function expectSandboxRefusal(res: Response) {
    expect(res.status, await res.clone().text()).toBe(409);
    expect(((await res.json()) as Launched).code).toBe("sandbox_backend_missing");
    expect(await db.select().from(runs)).toEqual([]);
  }
  const SANDBOX_ERROR = { field: "sandbox", code: "sandbox_backend_missing" };

  describe("a: an optional local integration the run starts without", () => {
    it("nothing to bind: launches with a not_connected warning, at every door, and readiness agrees", async () => {
      await seedCarrier({ [LOCAL]: { tools: ["search"] } });

      const ready = await readiness();
      expect(ready.blocks_run).toBe(false);
      expect(ready.errors).toEqual([]);
      await expectStartedWithout(await runAgent(), "not_connected");
      await expectStartedWithout(await runInline(inlineAgentManifest([LOCAL])), "not_connected");
      expect((await createSchedule()).status).toBe(201);
    });

    it("switched off in the space: launches with integration_not_active, and readiness agrees", async () => {
      await seedCarrier({ [LOCAL]: { tools: ["search"] } });
      await seedIntegrationConnection(ctx, LOCAL);
      await deactivatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, LOCAL);

      const ready = await readiness();
      expect(ready.blocks_run).toBe(false);
      expect(ready.errors).toEqual([]);
      await expectStartedWithout(await runAgent(), "integration_not_active");
    });
  });

  describe("b: a local integration the run carries, required or not", () => {
    it("bound to a connection: refused at every door, and readiness blocks on the sandbox", async () => {
      await seedCarrier({ [LOCAL]: { tools: ["search"] } });
      await seedIntegrationConnection(ctx, LOCAL);

      const ready = await readiness();
      expect(ready.blocks_run).toBe(true);
      expect(ready.errors).toEqual([expect.objectContaining(SANDBOX_ERROR)]);
      await expectSandboxRefusal(await runAgent());
      await expectSandboxRefusal(await runInline(inlineAgentManifest([LOCAL])));
      const schedule = await createSchedule();
      expect(schedule.status).toBe(409);
      expect(((await schedule.json()) as Launched).code).toBe("sandbox_backend_missing");
    });

    it("@appstrate/sandbox with required: false (no connection to bind) is refused too", async () => {
      await seedCarrier({ [SANDBOX]: {} });

      const ready = await readiness();
      expect(ready.blocks_run).toBe(true);
      expect(ready.errors).toEqual([expect.objectContaining(SANDBOX_ERROR)]);
      await expectSandboxRefusal(await runAgent());
    });
  });

  describe("c: a required local integration with no connection", () => {
    it("answers the connection refusal, the member's to fix, before the sandbox one", async () => {
      await seedCarrier({ [LOCAL]: { tools: ["search"], required: true } });

      const ready = await readiness();
      expect(ready.blocks_run).toBe(true);
      expect(ready.errors.map((e) => [e.field, e.code])).toEqual([
        [`integrations.${LOCAL}`, "not_connected"],
      ]);
      const res = await runAgent();
      expect(res.status).toBe(409);
      expect(((await res.json()) as Launched).code).toBe("missing_integration_connection");
      expect(await db.select().from(runs)).toEqual([]);
    });
  });
});

describe("the sandbox's network ceiling, recorded on the run", () => {
  const LOCAL = "@alpha/local-svc";
  const previous = process.env.SANDBOX_EGRESS;

  beforeEach(() => {
    process.env.SANDBOX_EGRESS = "closed";
    _resetCacheForTesting();
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.SANDBOX_EGRESS;
    else process.env.SANDBOX_EGRESS = previous;
    _resetCacheForTesting();
  });

  async function launched(res: Response) {
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = (await res.json()) as { id: string };
    const read = await app.request(`/api/runs/${id}`, {
      headers: { ...authHeaders(ctx), "X-Space-Id": ctx.defaultSpaceId },
    });
    expect(read.status).toBe(200);
    const [row] = await db.select().from(runs).where(eq(runs.id, id));
    return {
      row: row!.sandboxEgress,
      dto: ((await read.json()) as { sandbox_egress: string | null }).sandbox_egress,
    };
  }

  it("is `closed` on the row and the run under SANDBOX_EGRESS=closed for a sandbox agent", async () => {
    expect(await launched(await launch())).toEqual({ row: "closed", dto: "closed" });
  });

  it("is null for an agent whose only local runner requests no network", async () => {
    await seedConnectionTestIntegration(ctx, LOCAL);
    await seedIntegrationConnection(ctx, LOCAL);
    const res = await app.request("/api/runs/inline", {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        "X-Space-Id": ctx.defaultSpaceId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        manifest: inlineAgentManifest([LOCAL], { required: [LOCAL] }),
        prompt: "Search for something.",
      }),
    });
    expect(await launched(res)).toEqual({ row: null, dto: null });
  });
});

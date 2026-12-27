// SPDX-License-Identifier: Apache-2.0

/**
 * An integration the launch leaves out (`droppedIntegrations`) has no spawn spec, so no tool source
 * that could fail: when the agent marks it `required`, the run still ends as one whose required
 * integration did not start, whoever launched it, and its model is never asked.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { integrationConnections, runs } from "@appstrate/db/schema";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { INTEGRATION_DROPPED_EVENT } from "../../../src/services/run-context-builder.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import {
  launchInlineRun,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import { seedSchedule } from "../../helpers/seed.ts";
import { insertToolBlocks, policyTarget } from "../../helpers/tool-policy.ts";
import { warningSteps } from "../../helpers/transcript.ts";

const FORGE = "@dropreq/forge";
const API = "@dropreq/api";
const PLATFORM = "@appstrate/platform";
const TASK = "List the open issues.";
const NOT_STARTED = `Required integration '${FORGE}' failed to start`;

/** What each connection's `base_url` makes of the integration's server address. */
const BLOCKED = "https://169.254.169.254";
const UNRENDERABLE = "https://forge.example.com/?tenant=x";
/** A host the tests' egress rules resolve. */
const USABLE = "https://mcp.example.com";

describe("a required integration the launch drops", () => {
  let ctx: TestContext;
  let restoreSystemPackages: () => void = () => {};
  /** The model requests of the runs under test. */
  let asked: string[];

  scriptedRuns(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "dropreq" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    await seedProxyIntegration(ctx, {
      ...remoteIntegrationManifest({
        name: FORGE,
        url: "{$variable.base_url}/mcp",
        auths: { primary: bearerApiKeyAuth(["{$variable.base_url}/**"]) },
        tools_policy: { search: {} },
      }),
      variables: {
        schema: {
          type: "object",
          properties: { base_url: { type: "string", format: "uri" } },
          required: ["base_url"],
        },
      },
    });
    asked = [];
    scriptModel(async (body) => {
      asked.push(body);
      return "Done.";
    });
  });

  async function connect(label: string, baseUrl: string): Promise<string> {
    const id = await seedProxyConnection(ctx, FORGE, "primary", { token: "tok" }, label);
    await db
      .update(integrationConnections)
      .set({ variables: { base_url: baseUrl } })
      .where(eq(integrationConnections.id, id));
    return id;
  }

  const using = (id: string, config: Record<string, unknown>) => ({
    dependencies: { integrations: { [id]: "^1.0.0" } },
    integrations_configuration: { [id]: config },
  });
  const REQUIRED = using(FORGE, { tools: ["search"], required: true });

  const dropReasons = async (runId: string) =>
    (await warningSteps(runId, INTEGRATION_DROPPED_EVENT)).map(({ data }) => data.reason);

  for (const { reason, baseUrl, why } of [
    { reason: "remote_url_blocked", baseUrl: BLOCKED, why: "its server address is blocked" },
    {
      reason: "remote_url_unrenderable",
      baseUrl: UNRENDERABLE,
      why: "its server address cannot be built from the connection",
    },
  ]) {
    it(`fails a run launched by hand, saying why (${reason})`, async () => {
      await connect("main", baseUrl);

      const runId = await launchInlineRun(ctx, TASK, REQUIRED);

      const run = await runEnded(runId);
      expect(run.status).toBe("failed");
      expect(run.error).toBe(`${NOT_STARTED}: connection 'main': ${why}`);
      expect(asked).toEqual([]);
      // The run's page still opens on the drop, its detail included.
      expect(await dropReasons(runId)).toEqual([reason]);
    });
  }

  it("fails a run whose connection yields no credential to deliver", async () => {
    const id = await connect("main", USABLE);
    await db
      .update(integrationConnections)
      .set({ credentialsEncrypted: "not-an-envelope" })
      .where(eq(integrationConnections.id, id));

    const runId = await launchInlineRun(ctx, TASK, REQUIRED);

    const run = await runEnded(runId);
    expect(run.status).toBe("failed");
    expect(run.error).toBe(
      `${NOT_STARTED}: connection 'main': the connection's credentials cannot be delivered`,
    );
    expect(asked).toEqual([]);
    expect(await dropReasons(runId)).toEqual(["no_delivery"]);
  });

  it("fails a run bound to a set that lost one connection, naming each", async () => {
    const usable = await connect("usable", USABLE);
    const lost = await connect("lost", BLOCKED);

    const runId = await launchInlineRun(ctx, TASK, REQUIRED, {
      connection_overrides: { [FORGE]: [usable, lost] },
    });

    const run = await runEnded(runId);
    expect(run.status).toBe("failed");
    expect(run.error).toStartWith(NOT_STARTED);
    expect(run.error).toContain("connection 'lost': its server address is blocked");
    expect(run.error).toContain("connection 'usable': another connection bound with it");
    expect(asked).toEqual([]);
  });

  it("fails a run whose agent selects none of its tools, as one whose connection is bound", async () => {
    const OPEN = "@dropreq/open";
    await seedProxyIntegration(ctx, remoteIntegrationManifest({ name: OPEN }));

    const runId = await launchInlineRun(ctx, TASK, using(OPEN, { tools: [], required: true }));

    const run = await runEnded(runId);
    expect(run.status).toBe("failed");
    expect(run.error).toBe(
      `Required integration '${OPEN}' failed to start: this agent selects none of its tools`,
    );
    expect(asked).toEqual([]);
  });

  it("fails a scheduled run", async () => {
    await connect("main", BLOCKED);
    const agent = "@dropreq/nightly";
    await seedSchedulableAgent({
      id: agent,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      manifest: { name: agent, version: "1.0.0", type: "agent", ...REQUIRED },
    });
    const schedule = await seedSchedule({
      packageId: agent,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });

    await triggerScheduledRun(schedule.id);

    const [fired] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
    const run = await runEnded(fired!.id);
    expect(run.status).toBe("failed");
    expect(run.error).toStartWith(NOT_STARTED);
    expect(asked).toEqual([]);
  });

  it("fails a child run, and tells its parent why", async () => {
    await connect("main", BLOCKED);
    const parentTask = "Coordinate the issues.";
    let turns = 0;
    let told = "";
    scriptModel(async (body) => {
      if (!body.includes(parentTask)) {
        asked.push(body);
        return "Done.";
      }
      turns += 1;
      if (turns > 1) {
        told = body;
        return "The issues could not be listed.";
      }
      return {
        name: "start_run",
        arguments: {
          kind: "inline",
          manifest: { display_name: "Lister", ...REQUIRED },
          prompt: TASK,
        },
      };
    });

    // A child uses no integration its parent does not hold: the parent has it too, not `required`.
    const parentId = await launchInlineRun(ctx, parentTask, {
      dependencies: { integrations: { [PLATFORM]: "^1.0.0", [FORGE]: "^1.0.0" } },
      integrations_configuration: {
        [PLATFORM]: { tools: ["start_run"] },
        [FORGE]: { tools: ["search"] },
      },
    });

    expect((await runEnded(parentId)).status).toBe("success");
    const [child] = await db.select().from(runs).where(eq(runs.originRunId, parentId));
    expect(child).toMatchObject({ status: "failed" });
    expect(child!.error).toStartWith(NOT_STARTED);
    expect(told).toContain(NOT_STARTED);
    expect(asked).toEqual([]);
  });

  it("lets a run go on without the same integration when it is not required", async () => {
    await connect("main", BLOCKED);

    const runId = await launchInlineRun(ctx, TASK, using(FORGE, { tools: ["search"] }));

    expect(await runEnded(runId)).toMatchObject({ status: "success", error: null });
    expect(asked).toHaveLength(1);
    expect(await dropReasons(runId)).toEqual(["remote_url_blocked"]);
  });

  it("lets a run go on, degraded, when the space blocks every tool selected of a required one", async () => {
    await seedProxyIntegration(
      ctx,
      apiIntegrationManifest({
        name: API,
        apiCall: { authKey: "primary" },
        auths: { primary: bearerApiKeyAuth(["https://api.example.com/**"]) },
      }),
    );
    await seedProxyConnection(ctx, API, "primary", { token: "tok" });
    await insertToolBlocks(policyTarget(ctx, API), ["api_call"]);

    const runId = await launchInlineRun(
      ctx,
      TASK,
      using(API, { tools: ["api_call"], required: true }),
    );

    const run = await runEnded(runId);
    expect(run).toMatchObject({ status: "success", error: null });
    expect(run.metadata).toMatchObject({
      unavailable_tools: [{ integration_id: API, name: "api_call", reason: "blocked_in_space" }],
    });
    expect(await dropReasons(runId)).toEqual([]);
  });
});

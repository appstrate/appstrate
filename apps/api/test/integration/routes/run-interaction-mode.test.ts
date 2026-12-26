// SPDX-License-Identifier: Apache-2.0

/**
 * A run records the Conversation mark its agent carries when it starts, read from the SAVED
 * manifest whatever version it executes, and keeps it after the mark changes. Every launch door
 * creates its run through one of the two functions of `services/state/runs.ts`: `createRun`, held
 * here by four of them, and `createFailedRun`. Child runs: `services/run-tree.test.ts`; the Responses
 * API: `responses.test.ts`; the chat launches through the run API's own routes.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { packages } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedSchedule } from "../../helpers/seed.ts";
import { seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import {
  inlineAgentManifest,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { scriptModel, seedScriptedModel } from "../../helpers/scripted-model.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";

const app = getTestApp();

const MARK = { _meta: { "dev.appstrate/interaction": { mode: "conversation" } } };

describe("a run's interaction_mode", () => {
  let ctx: TestContext;
  let agentId: string;
  let manifest: Record<string, unknown>;
  let restoreSystemPackages: () => void;
  let transport: ReturnType<typeof inProcessRunTransport>;

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "interaction" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    transport = inProcessRunTransport();
    scriptModel(async () => "Done.");

    // Published without the mark: only the saved manifest ever carries it.
    agentId = `@${ctx.org.slug}/assistant`;
    manifest = { ...inlineAgentManifest(), name: agentId, version: "1.0.0", author: "tester" };
    await seedSchedulableAgent({
      id: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      manifest,
    });
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
    restoreSystemPackages();
  });

  /** Saves the agent without publishing it, as the editor does. */
  async function saveAgent(extra: Record<string, unknown>) {
    await db
      .update(packages)
      .set({ draftManifest: { ...manifest, ...extra } })
      .where(eq(packages.id, agentId));
  }

  /** Launches through `path` and answers the created run, as the door returned it. */
  async function launch(
    path: string,
    body: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    const res = await app.request(path, {
      method: "POST",
      headers: { ...authHeaders(ctx), ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { id: string; interaction_mode: string | null };
  }

  const launchAgent = (body?: Record<string, unknown>) =>
    launch(`/api/agents/${agentId}/run`, body);

  async function readMode(runId: string) {
    const res = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return ((await res.json()) as { interaction_mode: unknown }).interaction_mode;
  }

  /** The runs of a schedule, as the lists serve them. */
  async function listedModes(scheduleId: string) {
    const res = await app.request(
      `/api/schedules/${scheduleId}/runs?fields=status,interaction_mode`,
      { headers: authHeaders(ctx) },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { data: { status: string; interaction_mode: unknown }[] }).data;
  }

  it("is the saved agent's mark, though the version it runs carries none", async () => {
    await saveAgent(MARK);
    const run = await launchAgent();
    expect(run).toMatchObject({ version_ref: "1.0.0", interaction_mode: "conversation" });
    expect(await readMode(run.id)).toBe("conversation");
  });

  it("is null without a mark, and for one no reader knows", async () => {
    expect((await launchAgent()).interaction_mode).toBeNull();
    await saveAgent({ _meta: { "dev.appstrate/interaction": { mode: "form" } } });
    expect((await launchAgent()).interaction_mode).toBeNull();
  });

  it("keeps what it recorded when the mark is set, then removed; a new run reads the agent again", async () => {
    const before = await launchAgent();
    await waitForRunPipelineSettled();
    await saveAgent(MARK);
    const marked = await launchAgent({ previous_response_id: before.id });
    await waitForRunPipelineSettled();
    await saveAgent({});
    const rerun = await launchAgent({ rerun_from: marked.id });

    expect(await readMode(before.id)).toBeNull();
    expect(await readMode(marked.id)).toBe("conversation");
    expect(await readMode(rerun.id)).toBeNull();
  });

  it("is an inline run's own manifest's", async () => {
    const run = await launch("/api/runs/inline", {
      manifest: { ...inlineAgentManifest(), ...MARK },
      prompt: "Answer.",
    });
    expect(run.interaction_mode).toBe("conversation");
  });

  it("is recorded on a remote run", async () => {
    await saveAgent(MARK);
    const { id } = await launch(
      "/api/runs/remote",
      {
        source: { kind: "registry", packageId: agentId, stage: "published" },
        spaceId: ctx.defaultSpaceId,
        input: {},
      },
      RUNNER_PROTOCOL_HEADERS,
    );
    expect(await readMode(id)).toBe("conversation");
    // No loop of this process ends it.
    const cancelled = await app.request(`/api/runs/${id}/cancel`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(cancelled.status).toBe(200);
  });

  it("is recorded on a scheduled run", async () => {
    await saveAgent(MARK);
    const schedule = await seedSchedule({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });
    await triggerScheduledRun(schedule.id);
    await waitForRunPipelineSettled();
    expect(await listedModes(schedule.id)).toEqual([
      expect.objectContaining({ status: "success", interaction_mode: "conversation" }),
    ]);
  });

  it("is recorded on a scheduled run its preflight refused", async () => {
    const id = `@${ctx.org.slug}/unpublished`;
    await seedAgent({
      id,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: { ...manifest, name: id, ...MARK },
    });
    const schedule = await seedSchedule({
      packageId: id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });
    await triggerScheduledRun(schedule.id);
    expect(await listedModes(schedule.id)).toEqual([
      expect.objectContaining({ status: "failed", interaction_mode: "conversation" }),
    ]);
  });
});

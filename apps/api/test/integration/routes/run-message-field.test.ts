// SPDX-License-Identifier: Apache-2.0

/**
 * A run records the message field of the version it EXECUTES, and keeps it whatever the agent
 * becomes. Every launch door
 * creates its run through one of the two functions of `services/state/runs.ts`: `createRun`, held
 * here by four of them, and `createFailedRun`. Child runs: `services/run-tree.test.ts`; the Responses
 * API: `responses.test.ts`; the chat launches through the run API's own routes.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { packageDistTags, packages, packageVersions } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPublishedVersion, seedSchedule } from "../../helpers/seed.ts";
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

/** What a manifest adds to have one text input field, `name`, and to name it as its message field. */
const naming = (name: string) => ({
  input: { schema: { type: "object", properties: { [name]: { type: "string" } } } },
  _meta: { "dev.appstrate/interaction": { message_field: name } },
});

describe("a run's message_field", () => {
  let ctx: TestContext;
  let agentId: string;
  let manifest: Record<string, unknown>;
  let restoreSystemPackages: () => void;
  let transport: ReturnType<typeof inProcessRunTransport>;

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "messagefield" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    transport = inProcessRunTransport();
    scriptModel(async () => "Done.");

    agentId = `@${ctx.org.slug}/assistant`;
    manifest = {
      ...inlineAgentManifest(),
      name: agentId,
      version: "1.0.0",
      author: "tester",
      ...naming("request"),
    };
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

  /** Saves the agent with its field renamed, without publishing it, as the editor does. */
  const renameInDraft = (name: string) =>
    db
      .update(packages)
      .set({ draftManifest: { ...manifest, ...naming(name) } })
      .where(eq(packages.id, agentId));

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
    return (await res.json()) as { id: string; message_field: string | null };
  }

  const launchAgent = (body?: Record<string, unknown>) =>
    launch(`/api/agents/${agentId}/run`, body);

  async function readField(runId: string) {
    const res = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return ((await res.json()) as { message_field: unknown }).message_field;
  }

  /** The runs of a schedule, as the lists serve them. */
  async function listedFields(scheduleId: string) {
    const res = await app.request(`/api/schedules/${scheduleId}/runs?fields=status,message_field`, {
      headers: authHeaders(ctx),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { data: { status: string; message_field: unknown }[] }).data;
  }

  it("is the executed version's, whatever the draft names", async () => {
    await renameInDraft("question");
    const published = await launchAgent();
    expect(published).toMatchObject({ version_ref: "1.0.0", message_field: "request" });
    expect(await readField(published.id)).toBe("request");
    await waitForRunPipelineSettled();
    expect(await launch(`/api/agents/${agentId}/run?version=draft`)).toMatchObject({
      message_field: "question",
    });
  });

  it("is null for an agent that names none, though it declares a `message`", async () => {
    const { input } = naming("message");
    await seedPublishedVersion(agentId, "2.0.0", {
      manifest: { ...manifest, version: "2.0.0", input, _meta: {} },
    });
    expect((await launchAgent()).message_field).toBeNull();
  });

  it("stays what it was once the field is renamed; each launch reads the version it runs", async () => {
    const first = await launchAgent();
    await waitForRunPipelineSettled();
    await seedPublishedVersion(agentId, "2.0.0", {
      manifest: { ...manifest, version: "2.0.0", ...naming("question") },
    });
    const rerun = await launchAgent({ rerun_from: first.id });
    await waitForRunPipelineSettled();
    const continued = await launch(`/api/agents/${agentId}/run?version=1.0.0`, {
      previous_response_id: first.id,
    });

    expect(await readField(first.id)).toBe("request");
    expect(rerun).toMatchObject({ version_ref: "2.0.0", message_field: "question" });
    expect(continued.message_field).toBe("request");
  });

  it("is an inline run's own manifest's", async () => {
    const run = await launch("/api/runs/inline", {
      manifest: { ...inlineAgentManifest(), ...naming("question") },
      prompt: "Answer.",
    });
    expect(run.message_field).toBe("question");
  });

  it("is recorded on a remote run", async () => {
    await renameInDraft("question");
    const { id } = await launch(
      "/api/runs/remote",
      {
        source: { kind: "registry", packageId: agentId, stage: "published" },
        spaceId: ctx.defaultSpaceId,
        input: {},
      },
      RUNNER_PROTOCOL_HEADERS,
    );
    expect(await readField(id)).toBe("request");
    // No loop of this process ends it.
    const cancelled = await app.request(`/api/runs/${id}/cancel`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(cancelled.status).toBe(200);
  });

  /** Fires a schedule of the agent, and answers its runs. */
  async function fireSchedule(input: Record<string, unknown> = {}) {
    const schedule = await seedSchedule({
      packageId: agentId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      input,
    });
    await triggerScheduledRun(schedule.id);
    await waitForRunPipelineSettled();
    return listedFields(schedule.id);
  }

  it("is recorded on a scheduled run", async () => {
    await renameInDraft("question");
    expect(await fireSchedule()).toEqual([
      expect.objectContaining({ status: "success", message_field: "request" }),
    ]);
  });

  it("is recorded on a scheduled run refused once its version is read, and null before", async () => {
    const { input, ...rest } = naming("request");
    const required = { schema: { ...input.schema, required: ["request"] } };
    await seedPublishedVersion(agentId, "2.0.0", {
      manifest: { ...manifest, version: "2.0.0", input: required, ...rest },
    });
    await renameInDraft("question");
    expect(await fireSchedule()).toEqual([
      expect.objectContaining({ status: "failed", message_field: "request" }),
    ]);
    await db.delete(packageDistTags).where(eq(packageDistTags.packageId, agentId));
    await db.delete(packageVersions).where(eq(packageVersions.packageId, agentId));
    expect(await fireSchedule()).toEqual([
      expect.objectContaining({ status: "failed", message_field: null }),
    ]);
  });
});

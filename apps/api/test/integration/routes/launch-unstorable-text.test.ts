// SPDX-License-Identifier: Apache-2.0

/**
 * PostgreSQL stores neither a NUL nor a lone UTF-16 surrogate. Text a caller launches a run with,
 * or stores for later launches, has them replaced with U+FFFD, and the run reads what is stored.
 * The two launches of a child run are in `services/run-tree.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { auditEvents, packages, runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders } from "../../helpers/auth.ts";
import { db } from "../../helpers/db.ts";
import { responsesSuite, seedServedAgent } from "../../helpers/responses-api.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { runEnded, scriptModel } from "../../helpers/scripted-model.ts";

const app = getTestApp();
const RAW = "a\u0000b\uD800";
const SAFE = "a\uFFFDb\uFFFD";
const SAID = { text: SAFE, files: [] };

describe("launch text PostgreSQL cannot store", () => {
  const api = responsesSuite();

  async function send(method: string, path: string, body: unknown, headers = {}) {
    const response = await app.request(path, {
      method,
      headers: { ...authHeaders(api.ctx), "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.ok, text).toBe(true);
    return JSON.parse(text) as { id: string } & Record<string, unknown>;
  }

  /** The row of a run launched for a remote runner, ended since none works on it. */
  async function remoteRun(body: Record<string, unknown>) {
    await send(
      "POST",
      "/api/runs/remote",
      {
        spaceId: api.ctx.defaultSpaceId,
        message: { text: RAW },
        input: { topic: RAW },
        ...body,
      },
      RUNNER_PROTOCOL_HEADERS,
    );
    const rows = await db
      .update(runs)
      .set({ status: "success", sinkClosedAt: new Date() })
      .returning();
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  const inlineManifest = {
    name: "@inline/ignored",
    version: "0.0.0",
    type: "agent",
    schema_version: "0.3",
    _meta: { "dev.appstrate/interaction": { message: {} } },
  };

  it("a saved agent's run stores the message and the input its model reads", async () => {
    const requests: string[] = [];
    scriptModel(async (body) => {
      requests.push(body);
      return "Done.";
    });
    const { id } = await send("POST", `/api/agents/${api.agent}/run`, {
      message: { text: RAW },
      input: { topic: RAW, [RAW]: [{ [RAW]: RAW }] },
    });
    const run = await runEnded(id);
    expect(run.message).toEqual(SAID);
    expect(run.input).toEqual({ topic: SAFE, [SAFE]: [{ [SAFE]: SAFE }] });
    expect(requests[0]).toContain(SAFE);
  });

  it("an inline run, with its prompt and its manifest", async () => {
    const { id } = await send("POST", "/api/runs/inline", {
      manifest: { ...inlineManifest, description: RAW },
      prompt: `Say ${RAW}`,
      message: { text: RAW },
      input: { topic: RAW },
    });
    const run = await runEnded(id);
    expect(run).toMatchObject({ message: SAID, input: { topic: SAFE } });
    const [shadow] = await db.select().from(packages).where(eq(packages.id, run.packageId!));
    expect(shadow!.draftContent).toBe(`Say ${SAFE}`);
    expect(shadow!.draftManifest).toMatchObject({ description: SAFE });
  });

  it("a remote run of a saved agent, with its context snapshot", async () => {
    const agent = await seedServedAgent(api.ctx, "remote", { display_name: "Remote" });
    const run = await remoteRun({
      source: { kind: "registry", packageId: agent },
      contextSnapshot: { cwd: RAW },
    });
    expect(run).toMatchObject({
      message: SAID,
      input: { topic: SAFE },
      contextSnapshot: { cwd: SAFE },
    });
  });

  it("a remote inline run whose manifest declares no input schema", async () => {
    const run = await remoteRun({
      source: { kind: "inline", manifest: inlineManifest, prompt: `Say ${RAW}` },
    });
    expect(run).toMatchObject({ message: SAID, input: { topic: SAFE } });
  });

  it("a response, with the messages sent before", async () => {
    const { id } = await send("POST", "/api/responses", {
      model: api.agent,
      input: [
        { role: "user", content: RAW },
        { role: "assistant", content: RAW },
        { role: "user", content: RAW },
      ],
    });
    expect(await runEnded(id)).toMatchObject({
      message: SAID,
      reportedHistory: [
        { role: "user", content: SAFE },
        { role: "assistant", content: SAFE },
      ],
    });
  });

  it("a schedule, created then changed, each with its audit event", async () => {
    const created = await send("POST", `/api/agents/${api.agent}/schedules`, {
      cron_expression: "0 0 1 1 *",
      message: { text: RAW },
      input: { topic: `1 ${RAW}` },
    });
    expect(created).toMatchObject({
      message: { text: SAFE },
      input: { topic: `1 ${SAFE}` },
    });
    const changed = await send("PATCH", `/api/schedules/${created.id}`, {
      input: { topic: `2 ${RAW}` },
    });
    expect(changed.input).toEqual({ topic: `2 ${SAFE}` });
    const events = await db.select().from(auditEvents).orderBy(auditEvents.createdAt);
    expect(events.map(({ action }) => action)).toEqual(
      expect.arrayContaining(["schedule.created", "schedule.updated"]),
    );
  });

  it("the input values an agent keeps, for a space and for the organization", async () => {
    const agent = await seedServedAgent(api.ctx, "form", {
      fields: { topic: { type: "string" } },
      message: null,
    });
    const space = await send("PUT", `/api/agents/${agent}/input-settings`, {
      values: { topic: RAW },
      locked_fields: [],
    });
    expect(space.values).toEqual({ topic: SAFE });
    await send("PATCH", `/api/org-packages/${agent}/settings`, { values: { topic: RAW } });
    const { id } = await send("POST", `/api/agents/${agent}/run`, {});
    expect((await runEnded(id)).input).toEqual({ topic: SAFE });
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * `previous_response_id` on `POST /api/agents/{scope}/{name}/run` and `POST /api/runs/inline`: which
 * run a launch may continue, the refusal each other one gets, and what the new run records of its
 * conversation.
 *
 * Every refusal is asserted with what it must not leave behind: no run, no file, an upload still
 * to consume.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { files, packages, runs, storageDeletionJobs, uploads } from "@appstrate/db/schema";
import { terminalRunStatusValues } from "@appstrate/core/run-status";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedPublishedVersion,
  seedSchedule,
  seedSpace,
  seedUpload,
} from "../../helpers/seed.ts";
import { seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import {
  inlineAgentManifest,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { scriptedRuns, scriptModel, seedScriptedModel } from "../../helpers/scripted-model.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { compactInlineRuns } from "../../../src/services/inline-compaction.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";

const app = getTestApp();

interface RunBody {
  id: string;
  previous_response_id: string | null;
  exchange_id: string | null;
  previous_run: { id: string } | null;
}
interface Problem {
  code: string;
  detail: string;
  param?: string;
}

describe("previous_response_id", () => {
  let ctx: TestContext;
  let agentId: string;
  let otherAgentId: string;
  let restoreSystemPackages: () => void;

  scriptedRuns(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "continuation" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    agentId = `@${ctx.org.slug}/assistant`;
    otherAgentId = `@${ctx.org.slug}/other`;
    for (const id of [agentId, otherAgentId]) {
      await seedAgent({
        id,
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        draftManifest: {
          name: id,
          version: "1.0.0",
          type: "agent",
          input: {
            schema: {
              type: "object",
              properties: {
                message: { type: "string" },
                attachment: { type: "string", format: "uri", contentMediaType: "text/plain" },
              },
            },
          },
          _meta: { "dev.appstrate/interaction": { message: {} } },
        },
      });
      await seedPublishedVersion(id, "1.0.0");
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
    }
    scriptModel(async () => "Done.");
  });

  /** The headers of an API key of the owner's, holding `scopes`. */
  async function keyHeaders(...scopes: string[]) {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes,
    });
    return { Authorization: `Bearer ${key.rawKey}`, "X-Space-Id": ctx.defaultSpaceId };
  }

  function launch(
    body: Record<string, unknown>,
    {
      agent = agentId,
      version,
      headers = authHeaders(ctx),
    }: { agent?: string; version?: string; headers?: Record<string, string> } = {},
  ) {
    return app.request(`/api/agents/${agent}/run${version ? `?version=${version}` : ""}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function launched(res: Response): Promise<RunBody> {
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as RunBody;
  }

  /** The author keeps working on the agent: its draft is no longer the published version. */
  async function editDraft() {
    await db
      .update(packages)
      .set({
        draftContent: `Edited ${crypto.randomUUID()}`,
        updatedAt: new Date(Date.now() + 60_000),
      })
      .where(eq(packages.id, agentId));
  }

  /** The refusal of a launch that also carries an upload, and what it must leave untouched. */
  async function refusal(
    body: Record<string, unknown>,
    options: Parameters<typeof launch>[1] = {},
  ): Promise<{ status: number; body: Problem }> {
    const attachment = await seedUpload(ctx, { name: "note.txt", text: "note" });
    const before = await db.select({ id: runs.id }).from(runs);
    const res = await launch(
      "rerun_from" in body ? body : { input: { message: "Encore", attachment }, ...body },
      options,
    );
    const problem = (await res.json()) as Problem;
    expect(await db.select({ id: runs.id }).from(runs)).toHaveLength(before.length);
    expect(await db.select().from(files)).toHaveLength(0);
    // No workspace was written: nothing to roll back but the ended runs' own.
    const purged = await db
      .select({ key: storageDeletionJobs.storageKey })
      .from(storageDeletionJobs);
    expect(purged.filter(({ key }) => !before.some((run) => key.includes(run.id)))).toEqual([]);
    const [upload] = await db
      .select()
      .from(uploads)
      .where(eq(uploads.id, attachment.slice("upload://".length)));
    expect(upload!.consumedAt).toBeNull();
    return { status: res.status, body: problem };
  }

  describe("a run that can be continued", () => {
    it("links the new run to it, in a conversation named after the run that opened it", async () => {
      const first = await launched(await launch({ input: { message: "Bonjour" } }));
      expect(first).toMatchObject({
        previous_response_id: null,
        previous_run: null,
        exchange_id: null,
      });

      const opening = await seedTurn(ctx, agentId);
      const second = await launched(
        await launch({ input: { message: "Et ensuite ?" }, previous_response_id: opening.id }),
      );
      expect(second).toMatchObject({
        previous_response_id: opening.id,
        previous_run: { id: opening.id },
        exchange_id: opening.id,
      });
      const read = await app.request(`/api/runs/${second.id}`, { headers: authHeaders(ctx) });
      expect(await read.json()).toMatchObject({
        previous_response_id: opening.id,
        exchange_id: opening.id,
      });
    });

    it("keeps one conversation along the chain and across a fork", async () => {
      const opening = await seedTurn(ctx, agentId);
      const second = await seedTurn(ctx, agentId, { previous: opening });
      const [a, b] = await Promise.all([
        launch({ previous_response_id: second.id }),
        launch({ previous_response_id: second.id }),
      ]);
      const forks = [await launched(a), await launched(b)];
      const third = await launched(await launch({ previous_response_id: opening.id }));
      for (const fork of forks) {
        expect(fork).toMatchObject({
          previous_response_id: second.id,
          exchange_id: opening.id,
        });
      }
      expect(third).toMatchObject({
        previous_response_id: opening.id,
        exchange_id: opening.id,
      });
    });

    for (const status of terminalRunStatusValues) {
      it(`continues a run that ended \`${status}\``, async () => {
        const seed = status === "input_required" ? seedAskingTurn : seedTurn;
        const opening = await seed(ctx, agentId, { status });
        const message = { text: "Go on." };
        await launched(await launch({ previous_response_id: opening.id, message }));
      });
    }

    it("continues a draft with a draft, whatever changed in it", async () => {
      await editDraft();
      const opening = await seedTurn(ctx, agentId, { versionRef: "draft" });
      await launched(await launch({ previous_response_id: opening.id }, { version: "draft" }));
      await editDraft();
      await launched(await launch({ previous_response_id: opening.id }, { version: "draft" }));
      // Published since: the draft is that version again, and still the author's draft.
      await db
        .update(packages)
        .set({ updatedAt: new Date(Date.now() - 60_000) })
        .where(eq(packages.id, agentId));
      await launched(await launch({ previous_response_id: opening.id }, { version: "draft" }));
    });

    it("continues with the draft a run of that same unchanged draft, recorded under its version", async () => {
      await db
        .update(packages)
        .set({ updatedAt: new Date(Date.now() - 60_000) })
        .where(eq(packages.id, agentId));
      const opening = await seedTurn(ctx, agentId, { versionRef: "1.0.0" });
      await launched(await launch({ previous_response_id: opening.id }, { version: "draft" }));
    });

    it("continues a run of an older version when the launch names it", async () => {
      await seedPublishedVersion(agentId, "1.1.0");
      const opening = await seedTurn(ctx, agentId);
      await launched(await launch({ previous_response_id: opening.id }, { version: "1.0.0" }));
    });

    it("continues the last of several hundred turns", async () => {
      let previous = await seedTurn(ctx, agentId);
      const opening = previous;
      for (let i = 0; i < 300; i++) previous = await seedTurn(ctx, agentId, { previous });
      const run = await launched(await launch({ previous_response_id: previous.id }));
      expect(run).toMatchObject({
        previous_response_id: previous.id,
        exchange_id: opening.id,
      });
    }, 60_000);
  });

  describe("refusals", () => {
    it("refuses it beside rerun_from, and empty", async () => {
      const opening = await seedTurn(ctx, agentId);
      const both = await refusal({ previous_response_id: opening.id, rerun_from: opening.id });
      expect(both.status).toBe(400);
      expect(both.body.param).toBe("previous_response_id");
      await expectRejectedField(await launch({ previous_response_id: "" }), "previous_response_id");
    });

    it("answers a run the caller cannot read as `GET /api/runs/{id}` answers a missing one", async () => {
      const operator = await memberContext(ctx, "member", "operator");
      const colleague = await memberContext(ctx, "member", "operator");
      const theirs = await seedTurn(ctx, agentId, { userId: colleague.user.id });
      const stranger = await createTestContext({ orgSlug: "continuation-other" });
      const elsewhere = await seedTurn(stranger, agentId, {});
      const otherSpace = await seedSpace({ orgId: ctx.orgId, name: "Other" });
      const inOtherSpace = await seedTurn(ctx, agentId, { spaceId: otherSpace.id });
      const personal = await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
      const inPersonal = await seedTurn(ctx, agentId, { spaceId: personal.id });

      const missing = await app.request("/api/runs/run_missing", { headers: authHeaders(ctx) });
      const expected = (await missing.json()) as Record<string, unknown>;
      const { instance: _i, request_id: _r, requestId: _q, ...shape } = expected;
      for (const [id, headers] of [
        ["run_missing", authHeaders(ctx)],
        [elsewhere.id, authHeaders(ctx)],
        [inOtherSpace.id, authHeaders(ctx)],
        [inPersonal.id, authHeaders(ctx)],
        [theirs.id, authHeaders(operator)],
      ] as const) {
        const refused = await refusal({ previous_response_id: id }, { headers });
        expect(refused.status).toBe(404);
        const {
          instance: _instance,
          request_id: _request,
          requestId: _camel,
          ...answered
        } = refused.body as unknown as Record<string, unknown>;
        expect(answered).toEqual(shape);
      }
      // Read under `runs:read-all`: the same run is continued.
      await launched(await launch({ previous_response_id: theirs.id }));
    });

    it("refuses a run of another agent, an inline run included", async () => {
      const other = await seedTurn(ctx, otherAgentId);
      const inline = await app.request("/api/runs/inline", {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ manifest: inlineAgentManifest(), prompt: "Résume." }),
      });
      const inlineRun = (await inline.json()) as { id: string };
      await waitForRunPipelineSettled();
      await db.delete(storageDeletionJobs);
      const orphan = await seedTurn(ctx, agentId, { packageId: null });
      for (const id of [other.id, inlineRun.id, orphan.id]) {
        const refused = await refusal({ previous_response_id: id });
        expect(refused).toMatchObject({
          status: 409,
          body: { code: "previous_run_agent_mismatch" },
        });
      }
    });

    it("refuses a run that has not finished", async () => {
      for (const status of ["pending", "running"] as const) {
        const living = await seedTurn(ctx, agentId, { status });
        const refused = await refusal({ previous_response_id: living.id });
        expect(refused).toMatchObject({ status: 409, body: { code: "previous_run_not_finished" } });
        await db.update(runs).set({ status: "success" }).where(eq(runs.id, living.id));
      }
    });

    it("refuses another version, naming the one to ask for", async () => {
      await seedPublishedVersion(agentId, "1.1.0");
      await editDraft();
      const published = await seedTurn(ctx, agentId);
      const draft = await seedTurn(ctx, agentId, { versionRef: "draft" });
      for (const [id, version, named] of [
        [published.id, undefined, "version=1.0.0"],
        [published.id, "draft", "version=1.0.0"],
        [draft.id, undefined, "version=draft"],
        [draft.id, "1.0.0", "version=draft"],
      ] as const) {
        const refused = await refusal({ previous_response_id: id }, { version });
        expect(refused).toMatchObject({
          status: 409,
          body: { code: "previous_run_version_mismatch" },
        });
        expect(refused.body.detail).toContain(named);
      }
    });

    it("refuses a chain whose context is no longer whole", async () => {
      const unavailable = {
        status: 409,
        body: { code: "previous_run_context_unavailable" },
      };
      const purged = await seedTurn(ctx, agentId, { taskStored: false });
      expect(await refusal({ previous_response_id: purged.id })).toMatchObject(unavailable);

      const remote = await seedTurn(ctx, agentId, { runOrigin: "remote" });
      expect(await refusal({ previous_response_id: remote.id })).toMatchObject(unavailable);

      // Purged in the middle of the chain.
      const opening = await seedTurn(ctx, agentId);
      const middle = await seedTurn(ctx, agentId, { previous: opening, taskStored: false });
      const last = await seedTurn(ctx, agentId, { previous: middle });
      expect(await refusal({ previous_response_id: last.id })).toMatchObject(unavailable);

      // Deleted in the middle, then at the start: the link is emptied, the conversation is not.
      const first = await seedTurn(ctx, agentId);
      const second = await seedTurn(ctx, agentId, { previous: first });
      const third = await seedTurn(ctx, agentId, { previous: second });
      const fourth = await seedTurn(ctx, agentId, { previous: third });
      await db.delete(runs).where(eq(runs.id, second.id));
      const [broken] = await db.select().from(runs).where(eq(runs.id, third.id));
      expect(broken).toMatchObject({ previousRunId: null, exchangeId: first.id });
      for (const id of [third.id, fourth.id]) {
        expect(await refusal({ previous_response_id: id })).toMatchObject(unavailable);
      }
      await launched(await launch({ previous_response_id: first.id }));
    });

    it("refuses a chain holding a run the caller cannot read", async () => {
      const operator = await memberContext(ctx, "member", "operator");
      const opening = await seedTurn(ctx, agentId);
      const own = await seedTurn(ctx, agentId, {
        previous: opening,
        userId: operator.user.id,
      });
      expect(
        await refusal({ previous_response_id: own.id }, { headers: authHeaders(operator) }),
      ).toMatchObject({ status: 409, body: { code: "previous_run_context_unavailable" } });
    });

    it("judges in one order: reading, agent, end, version, context", async () => {
      const operator = await memberContext(ctx, "member", "operator");
      const wrong = { status: "running", versionRef: "0.9.0", taskStored: false } as const;
      const headers = authHeaders(operator);

      const unreadable = await seedTurn(ctx, otherAgentId, wrong);
      expect(await refusal({ previous_response_id: unreadable.id }, { headers })).toMatchObject({
        status: 404,
      });
      expect(await refusal({ previous_response_id: unreadable.id })).toMatchObject({
        body: { code: "previous_run_agent_mismatch" },
      });
      const running = await seedTurn(ctx, agentId, wrong);
      expect(await refusal({ previous_response_id: running.id })).toMatchObject({
        body: { code: "previous_run_not_finished" },
      });
      await db.update(runs).set({ status: "success" });
      expect(await refusal({ previous_response_id: running.id })).toMatchObject({
        body: { code: "previous_run_version_mismatch" },
      });
      await db.update(runs).set({ versionRef: "1.0.0" });
      expect(await refusal({ previous_response_id: running.id })).toMatchObject({
        body: { code: "previous_run_context_unavailable" },
      });
      expect(
        await refusal({ previous_response_id: "run_missing", rerun_from: "run_missing" }),
      ).toMatchObject({ status: 400 });
    });
  });

  describe("callers", () => {
    it("continues within a personal space", async () => {
      const personal = await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
      const scope = { orgId: ctx.orgId, spaceId: personal.id };
      const mine = `@${ctx.org.slug}/mine`;
      await seedAgent({
        id: mine,
        orgId: ctx.orgId,
        homeSpaceId: personal.id,
        createdBy: ctx.user.id,
      });
      await seedPublishedVersion(mine, "1.0.0");
      await activatePackage(scope, mine);
      const opening = await seedTurn(ctx, mine, { spaceId: personal.id });
      const headers = authHeaders(ctx, { "X-Space-Id": personal.id });
      await launched(await launch({ previous_response_id: opening.id }, { agent: mine, headers }));
    });

    it("continues, by API key, what the key reads whole: its creator's runs, others' with `agents:read`", async () => {
      const colleague = await memberContext(ctx, "member", "operator");
      const own = await seedTurn(ctx, agentId);
      const theirs = await seedTurn(ctx, agentId, { userId: colleague.user.id });
      const plain = await keyHeaders("agents:run", "runs:read");
      await launched(await launch({ previous_response_id: own.id }, { headers: plain }));
      expect(await refusal({ previous_response_id: theirs.id }, { headers: plain })).toMatchObject({
        status: 404,
      });
      // Reading no run, not even its creator's; or others' runs, but not what they were given.
      for (const [scopes, id] of [
        [["agents:run", "agents:read"], own.id],
        [["agents:run", "runs:read-all"], theirs.id],
      ] as const) {
        const headers = await keyHeaders(...scopes);
        expect(await refusal({ previous_response_id: id }, { headers })).toMatchObject({
          status: 404,
        });
      }
      const every = await keyHeaders("agents:run", "agents:read", "runs:read-all");
      await launched(await launch({ previous_response_id: theirs.id }, { headers: every }));
    });

    it("keeps an end user to its own runs", async () => {
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const [endUser, other] = [await seedEndUser(scope), await seedEndUser(scope)];
      const key = await seedApiKey({
        ...scope,
        createdBy: ctx.user.id,
        scopes: ["agents:run", "runs:read"],
      });
      const headers = {
        Authorization: `Bearer ${key.rawKey}`,
        "X-Space-Id": ctx.defaultSpaceId,
        "Appstrate-User": endUser.id,
      };
      const as = (endUserId: string) => ({ userId: null, endUserId });
      const own = await seedTurn(ctx, agentId, as(endUser.id));
      const theirs = await seedTurn(ctx, agentId, as(other.id));
      const run = await launched(await launch({ previous_response_id: own.id }, { headers }));
      expect(run.exchange_id).toBe(own.id);
      for (const id of [theirs.id, (await seedTurn(ctx, agentId)).id]) {
        expect(await refusal({ previous_response_id: id }, { headers })).toMatchObject({
          status: 404,
        });
      }
    });
  });

  describe("rerun_from", () => {
    it("replays a continuation with the run it continued", async () => {
      const opening = await seedTurn(ctx, agentId);
      const second = await seedTurn(ctx, agentId, {
        previous: opening,
        input: { message: "Et en anglais ?" },
      });
      const replay = await launched(await launch({ rerun_from: second.id }));
      expect(replay).toMatchObject({
        previous_response_id: opening.id,
        exchange_id: opening.id,
        input: { message: "Et en anglais ?" },
      });
      // Under another input, it keeps its place.
      const input = { message: "Et en espagnol ?" };
      expect(await launched(await launch({ rerun_from: second.id, input }))).toMatchObject({
        previous_response_id: opening.id,
        input,
      });
      const first = await launched(await launch({ rerun_from: opening.id }));
      expect(first).toMatchObject({ previous_response_id: null, exchange_id: null });
    });

    it("replays, by API key, what the key may continue: its creator's runs, others' with `agents:read`", async () => {
      const colleague = await memberContext(ctx, "member", "operator");
      const own = await seedTurn(ctx, agentId);
      const theirs = await seedTurn(ctx, agentId, { userId: colleague.user.id });
      const missing = { status: 404, body: { code: "not_found", detail: "Run not found" } };
      expect(await refusal({ rerun_from: "run_missing" })).toMatchObject(missing);
      for (const [scopes, { id }, replayed] of [
        [["runs:read"], own, true],
        [["runs:read"], theirs, false],
        // Others' runs, but not what they were given.
        [["runs:read-all"], own, true],
        [["runs:read-all"], theirs, false],
        [["runs:read-all", "agents:read"], theirs, true],
        // No run, not even its creator's.
        [[], own, false],
        [["agents:read"], own, false],
      ] as const) {
        const headers = await keyHeaders("agents:run", ...scopes);
        const body = { rerun_from: id };
        if (replayed) await launched(await launch(body, { headers }));
        // Nothing tells a run it may not read from one there is not.
        else expect(await refusal(body, { headers }), scopes.join()).toMatchObject(missing);
      }
    });

    it("refuses an id no run can have, naming its field", async () => {
      expect(await refusal({ rerun_from: "run_\u0000" })).toMatchObject({
        status: 400,
        body: { code: "validation_failed", errors: [{ field: "rerun_from" }] },
      });
    });

    it("refuses it as a continuation is refused", async () => {
      await seedPublishedVersion(agentId, "1.1.0");
      const opening = await seedTurn(ctx, agentId);
      const second = await seedTurn(ctx, agentId, { previous: opening });
      expect(await refusal({ rerun_from: second.id })).toMatchObject({
        status: 409,
        body: { code: "previous_run_version_mismatch" },
      });
      // The run it continued is gone: the replayed input would lose the context it answers.
      await db.delete(runs).where(eq(runs.id, opening.id));
      expect(await refusal({ rerun_from: second.id }, { version: "1.0.0" })).toMatchObject({
        status: 409,
        body: { code: "previous_run_context_unavailable" },
      });
    });
  });

  describe("run lists", () => {
    const listed = async (path: string, headers = authHeaders(ctx)) => {
      const res = await app.request(path, { headers });
      expect(res.status, await res.clone().text()).toBe(200);
      return ((await res.json()) as { data: RunBody[] }).data;
    };

    it("lists the turns that follow a run, those the caller reads", async () => {
      const operator = await memberContext(ctx, "member", "operator");
      const opening = await seedTurn(ctx, agentId);
      const mine = await seedTurn(ctx, agentId, { previous: opening });
      const theirs = await seedTurn(ctx, agentId, {
        previous: opening,
        userId: operator.user.id,
      });
      await seedTurn(ctx, agentId, { previous: mine });
      for (const path of ["/api/runs", `/api/agents/${agentId}/runs`]) {
        const url = `${path}?previous_response_id=${opening.id}`;
        const all = await listed(url);
        expect(all.map((run) => run.id).sort()).toEqual([mine.id, theirs.id].sort());
        expect(all[0]).toMatchObject({
          previous_response_id: opening.id,
          exchange_id: opening.id,
        });
        const own = await listed(url, authHeaders(operator));
        expect(own.map((run) => run.id)).toEqual([theirs.id]);
        expect(await listed(`${path}?previous_response_id=run_missing`)).toEqual([]);
      }
    });

    it("refuses the filter on a schedule's runs, which continue none", async () => {
      const schedule = await seedSchedule({
        packageId: agentId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      });
      const path = `/api/schedules/${schedule.id}/runs`;
      expect(await listed(path)).toEqual([]);
      const res = await app.request(`${path}?previous_response_id=run_x`, {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(400);
    });

    it("selects what a run says of the one it continues", async () => {
      const opening = await seedTurn(ctx, agentId);
      const second = await seedTurn(ctx, agentId, { previous: opening });
      expect(
        await listed(
          `/api/runs?previous_response_id=${opening.id}&fields=previous_response_id,previous_run,exchange_id`,
        ),
      ).toEqual([
        {
          id: second.id,
          previous_response_id: opening.id,
          previous_run: expect.objectContaining({ id: opening.id }),
          exchange_id: opening.id,
        },
      ]);
    });
  });

  describe("an inline run", () => {
    const post = (path: string, body: Record<string, unknown>, headers = authHeaders(ctx)) =>
      app.request(path, {
        method: "POST",
        headers: { ...headers, ...RUNNER_PROTOCOL_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const inline = (prompt: string, previous?: string) => ({
      manifest: inlineAgentManifest(),
      prompt,
      ...(previous !== undefined && { previous_response_id: previous }),
    });
    const packageOf = async (id: string) =>
      (await db.select({ packageId: runs.packageId }).from(runs).where(eq(runs.id, id)))[0]!
        .packageId!;

    it("continues another, whose exchange it knows, and does what its own prompt says", async () => {
      const bodies: string[] = [];
      scriptModel(async (body) => {
        bodies.push(body);
        return `Answer ${bodies.length}.`;
      });
      const first = await launched(await post("/api/runs/inline", inline("List the invoices.")));
      await waitForRunPipelineSettled();
      const second = await launched(
        await post("/api/runs/inline", inline("Now their total.", first.id)),
      );
      await waitForRunPipelineSettled();
      expect(second).toMatchObject({
        previous_response_id: first.id,
        previous_run: { id: first.id },
        exchange_id: first.id,
      });
      // Each has a definition of its own, purged with it.
      expect(await packageOf(second.id)).not.toBe(await packageOf(first.id));

      const [opening, next] = bodies;
      expect(opening).toContain("List the invoices.");
      const said = ["List the invoices.", "Answer 1.", "Now their total."].map((text) =>
        next!.indexOf(text),
      );
      expect(said).not.toContain(-1);
      expect(said).toEqual(said.toSorted((a, b) => a - b));
      expect(next).toContain("what to do now is at the end of this message.");

      // The same prompt again is a request again.
      const third = await launched(
        await post("/api/runs/inline", inline("Now their total.", second.id)),
      );
      await waitForRunPipelineSettled();
      expect(third.exchange_id).toBe(first.id);
      expect(bodies.at(-1)!.split("Now their total.")).toHaveLength(3);
    });

    it("is refused, by the launch and its validation alike, what it cannot continue", async () => {
      const own = await launched(await post("/api/runs/inline", inline("Résume.")));
      await waitForRunPipelineSettled();
      const shadow = await packageOf(own.id);
      const saved = await seedTurn(ctx, agentId);
      const orphan = await seedTurn(ctx, agentId, { packageId: null });
      const running = await seedTurn(ctx, shadow, { status: "running" });
      const purged = await seedTurn(ctx, shadow, { taskStored: false });
      const colleague = await memberContext(ctx, "member", "operator");
      const theirs = await seedTurn(ctx, shadow, { userId: colleague.user.id });
      // Composes inline runs, and reads no run but its creator's.
      const narrow = await keyHeaders("agents:write", "agents:run", "runs:read");
      const before = await db.$count(runs);
      const shadows = () => db.$count(packages, eq(packages.ephemeral, true));
      const shadowsBefore = await shadows();
      for (const [previous, status, code, headers] of [
        ["run_missing", 404, "not_found"],
        [saved.id, 409, "previous_run_agent_mismatch"],
        [orphan.id, 409, "previous_run_agent_mismatch"],
        [running.id, 409, "previous_run_not_finished"],
        [purged.id, 409, "previous_run_context_unavailable"],
        [theirs.id, 404, "not_found", narrow],
      ] as const) {
        for (const path of ["/api/runs/inline", "/api/runs/inline/validate"]) {
          const res = await post(path, inline("Encore.", previous), headers);
          expect(res.status, `${path} ${previous}`).toBe(status);
          expect(await res.json()).toMatchObject({ code });
        }
      }
      for (const path of ["/api/runs/inline", "/api/runs/inline/validate"]) {
        await expectRejectedField(await post(path, inline("Encore.", "")), "previous_response_id");
      }
      const valid = await post("/api/runs/inline/validate", inline("Encore.", own.id));
      expect(valid.status, await valid.clone().text()).toBe(200);
      expect(await db.$count(runs)).toBe(before);
      expect(await shadows()).toBe(shadowsBefore);
      await db.update(runs).set({ status: "success" }).where(eq(runs.id, running.id));
    });

    it("cannot be continued once its details were purged", async () => {
      const own = await launched(await post("/api/runs/inline", inline("Résume.")));
      await waitForRunPipelineSettled();
      await db
        .update(packages)
        .set({ createdAt: new Date(Date.now() - 3 * 86_400_000) })
        .where(eq(packages.id, await packageOf(own.id)));
      expect(await compactInlineRuns(2)).toMatchObject({ compactedPackages: 1 });
      const res = await post("/api/runs/inline", inline("Encore.", own.id));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "previous_run_context_unavailable" });
    });
  });

  it("is refused by a remote run, whose loop this platform does not hold", async () => {
    const opening = await seedTurn(ctx, agentId);
    const res = await app.request("/api/runs/remote", {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        ...RUNNER_PROTOCOL_HEADERS,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: { kind: "inline", manifest: inlineAgentManifest(), prompt: "Résume." },
        spaceId: ctx.defaultSpaceId,
        previous_response_id: opening.id,
      }),
    });
    await expectRejectedField(res, "previous_response_id");
    expect(await db.select().from(runs)).toHaveLength(1);
  });
});

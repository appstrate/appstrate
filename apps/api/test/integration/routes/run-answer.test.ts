// SPDX-License-Identifier: Apache-2.0

/**
 * A run that asked, answered, skipped or abandoned: what the run that answers is launched with, what
 * leaves the question open, and what a reader is told. Who may: `run-answer-doors.test.ts`; two at
 * once: `integration/services/run-answer-concurrency.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  auditEvents,
  integrationPins,
  packages,
  packageVersions,
  runs,
} from "@appstrate/db/schema";
import type { ResolvedConnection } from "@appstrate/core/integration";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import { compactInlineRuns } from "../../../src/services/inline-compaction.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { _setRunLimitsForTesting, initRunLimits } from "../../../src/services/run-limits.ts";
import { deactivatePackage, activatePackage } from "../../../src/services/space-packages.ts";
import type { AgentManifest } from "../../../src/types/index.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import { PERIOD, seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { useFakeSandboxBackend } from "../../helpers/fake-sandbox.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import {
  inlineAgentManifest,
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  created,
  postJson,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import {
  seedAgent,
  seedApiKey,
  seedInlineAgent,
  seedPublishedVersion,
} from "../../helpers/seed.ts";
import { getDiscoveredModules, withModules } from "../../helpers/test-modules.ts";

const app = getTestApp();
const ANSWER = { answers: [{ choices: ["Monthly"], text: "from January" }] };
const INTEGRATION = "@answering/service";

interface RunBody {
  id: string;
  status: string;
  answered: boolean;
  answered_by_run_id: string | null;
  question: {
    asked: { call_id: string; questions: unknown[] } | null;
    answer: object | null;
    awaiting: string | null;
    can_answer: boolean;
    can_abandon: boolean;
  } | null;
}

describe("a question a run asked", () => {
  let ctx: TestContext;
  let agentId: string;
  let modelId: string;
  /** The requests the model of the answering runs received. */
  let bodies: string[];
  let restoreSystemPackages: () => void;
  useFakeSandboxBackend();
  scriptedRuns(() => {
    restoreSystemPackages();
    initRunLimits();
  });

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "answering" });
    modelId = await seedScriptedModel(ctx.orgId);
    await setDefaultModel(ctx.orgId, modelId);
    bodies = [];
    scriptModel(async (body) => {
      bodies.push(body);
      return "Done.";
    });
    agentId = `@${ctx.org.slug}/assistant`;
    await seedConnectionTestIntegration(ctx, INTEGRATION);
    const draftManifest = {
      ...inlineAgentManifest([INTEGRATION]),
      name: agentId,
      version: "1.0.0",
      // An answer is asked for none of it.
      input: {
        schema: {
          type: "object",
          properties: { subject: { type: "string" } },
          required: ["subject"],
        },
      },
      _meta: { "dev.appstrate/interaction": { message: {} } },
    };
    await seedAgent({
      id: agentId,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest,
    });
    await seedPublishedVersion(agentId, "1.0.0", { manifest: draftManifest });
    await activatePackage(scope(), agentId);
  });

  const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
  const post = (path: string, body?: unknown, headers?: Record<string, string>) =>
    postJson(ctx, path, body, headers);
  const answer = (id: string, body: unknown = ANSWER, headers?: Record<string, string>) =>
    post(`/api/runs/${id}/answer`, body, headers);
  const abandon = (id: string) => post(`/api/runs/${id}/cancel`);
  const refusal = async (response: Response) => ({
    status: response.status,
    ...((await response.json()) as { code: string; param?: string }),
  });
  async function read(id: string, headers = authHeaders(ctx)): Promise<RunBody> {
    const response = await app.request(`/api/runs/${id}`, { headers });
    expect(response.status).toBe(200);
    return (await response.json()) as RunBody;
  }
  const rowOf = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const answers = (id: string) => db.$count(runs, eq(runs.previousRunId, id));
  const openingOf = async (id: string) => {
    const response = await app.request(`/api/runs/${id}/transcript`, { headers: authHeaders(ctx) });
    const { data } = (await response.json()) as { data: { role?: string; parts?: unknown[] }[] };
    return data.find((entry) => entry.role !== "system");
  };
  async function expectOpen(id: string) {
    expect(await answers(id)).toBe(0);
    expect(await read(id)).toMatchObject({
      status: "input_required",
      answered: false,
      answered_by_run_id: null,
      question: { answer: null, awaiting: "user", can_answer: true, can_abandon: true },
    });
  }

  describe("answered", () => {
    it("launches the run that goes on from it, which opens on the answer", async () => {
      const asked = await seedAskingTurn(ctx, agentId);
      await expectOpen(asked.id);
      expect((await read(asked.id)).question!.asked).toEqual({
        call_id: "call_ask",
        questions: [PERIOD],
      });
      const run = await created(await answer(asked.id));
      expect((await read(run.id)).question).toBeNull();
      expect(await runEnded(run.id)).toMatchObject({
        status: "success",
        previousRunId: asked.id,
        exchangeId: asked.id,
        versionRef: "1.0.0",
        input: null,
      });
      expect(await openingOf(run.id)).toMatchObject({
        role: "tool",
        parts: [{ id: "call_ask", response: ANSWER }],
      });
      expect(bodies[0]).toContain("Chosen: Monthly\\nWritten: from January");
      expect(await read(asked.id)).toMatchObject({
        status: "input_required",
        answered: true,
        answered_by_run_id: run.id,
        question: { answer: ANSWER, awaiting: null, can_answer: false, can_abandon: false },
      });
      const again = await refusal(await answer(asked.id));
      expect(again).toMatchObject({
        status: 409,
        code: "run_already_answered",
        answered_by_run_id: run.id,
      });
      expect(await refusal(await abandon(asked.id))).toMatchObject({
        status: 409,
        code: "run_already_answered",
      });
    });

    it("or skipped", async () => {
      const asked = await seedAskingTurn(ctx, agentId);
      const run = await created(await answer(asked.id, { skipped: true }));
      await runEnded(run.id);
      expect(await openingOf(run.id)).toMatchObject({ parts: [{ response: { skipped: true } }] });
      expect((await read(asked.id)).question!.answer).toEqual({ skipped: true });
      expect(bodies[0]).toContain("go on without asking it again");
    });

    it("by what does not fit it is refused, and stays open", async () => {
      const asked = await seedAskingTurn(ctx, agentId);
      for (const body of [
        { ...ANSWER, skipped: true },
        { answers: [{ choices: ["Weekly"] }] },
        { ...ANSWER, input: {} },
      ]) {
        const refused = await refusal(await answer(asked.id, body));
        expect({ body, status: refused.status }).toEqual({ body, status: 400 });
      }
      await expectOpen(asked.id);
    });

    it("only while it waits", async () => {
      for (const status of ["success", "failed", "cancelled", "running"] as const) {
        const { id } = await seedTurn(ctx, agentId, { status });
        expect(await refusal(await answer(id))).toMatchObject({
          status: 409,
          code: "run_not_awaiting_answer",
        });
        expect((await read(id)).question).toBeNull();
        await db.update(runs).set({ status: "success" }).where(eq(runs.id, id));
      }
      expect((await answer("run_missing")).status).toBe(404);
    });

    it("once for a same idempotency key, whose replay is the same run", async () => {
      const asked = await seedAskingTurn(ctx, agentId);
      const headers = { ...authHeaders(ctx), "Idempotency-Key": crypto.randomUUID() };
      const run = await created(await answer(asked.id, ANSWER, headers));
      expect((await created(await answer(asked.id, ANSWER, headers))).id).toBe(run.id);
      expect(await answers(asked.id)).toBe(1);
    });
  });

  describe("is answered under what its run was launched with", () => {
    it("its version, whatever was published or drafted since", async () => {
      const asked = await seedAskingTurn(ctx, agentId);
      const drafted = await seedAskingTurn(ctx, agentId, { versionRef: "draft" });
      await seedPublishedVersion(agentId, "2.0.0");
      await db
        .update(packages)
        .set({ draftContent: "Edited.", updatedAt: new Date(Date.now() + 60_000) })
        .where(eq(packages.id, agentId));
      for (const { id, versionRef } of [asked, drafted]) {
        const run = await created(await answer(id));
        expect((await rowOf(run.id)).versionRef).toBe(versionRef);
      }
    });

    it("its model, its generation settings and its connections", async () => {
      const [kept, other] = [
        await seedIntegrationConnection(ctx, INTEGRATION),
        await seedIntegrationConnection(ctx, INTEGRATION),
      ];
      const chosen = {
        modelId: await seedScriptedModel(ctx.orgId, "chosen"),
        generationConfigOverride: { temperature: 0.2 },
        connectionOverrides: { [INTEGRATION]: [kept] },
      };
      const asked = await seedAskingTurn(ctx, agentId, chosen);
      const run = await created(await answer(asked.id));
      expect(await rowOf(run.id)).toMatchObject(chosen);
      // What the answer states wins.
      const second = await seedAskingTurn(ctx, agentId, chosen);
      const overridden = await created(
        await answer(second.id, { ...ANSWER, connection_overrides: { [INTEGRATION]: [other] } }),
      );
      expect((await rowOf(overridden.id)).connectionOverrides).toEqual({ [INTEGRATION]: [other] });
      // What the agent no longer declares goes with it; a model that is gone is chosen again.
      const gone = await seedAskingTurn(ctx, agentId, {
        modelId: crypto.randomUUID(),
        connectionOverrides: { [INTEGRATION]: [kept], "@gone/service": [kept] },
        dependencyOverrides: { "@gone/skill": "1.0.0" },
      });
      const chosenNow = await created(await answer(gone.id));
      expect(await rowOf(chosenNow.id)).toMatchObject({
        modelId,
        connectionOverrides: { [INTEGRATION]: [kept] },
        dependencyOverrides: null,
      });
    });

    it("the same by a message, and when it is run again: what the launch states wins", async () => {
      const connection = await seedIntegrationConnection(ctx, INTEGRATION);
      const chosen = {
        modelId: await seedScriptedModel(ctx.orgId, "chosen"),
        generationConfigOverride: { temperature: 0.2 },
        // Turned off for this run: the connection that is there must not come back.
        connectionOverrides: { [INTEGRATION]: [] },
      };
      const launch = (body: Record<string, unknown>) =>
        post(`/api/agents/${agentId}/run`, { message: { text: "Monthly" }, ...body });
      const asked = await seedAskingTurn(ctx, agentId, chosen);
      const run = await created(await launch({ previous_response_id: asked.id }));
      expect(await rowOf(run.id)).toMatchObject({ ...chosen, previousRunId: asked.id });
      const again = await created(await post(`/api/agents/${agentId}/run`, { rerun_from: run.id }));
      expect(await rowOf(again.id)).toMatchObject({ ...chosen, previousRunId: asked.id });

      const second = await seedAskingTurn(ctx, agentId, chosen);
      const stated = { modelId, connection_overrides: { [INTEGRATION]: [connection] } };
      const other = await created(await launch({ previous_response_id: second.id, ...stated }));
      expect(await rowOf(other.id)).toMatchObject({
        ...chosen,
        modelId,
        connectionOverrides: { [INTEGRATION]: [connection] },
      });
      // A run that asked nothing is continued as it is launched.
      const plain = await seedTurn(ctx, agentId, chosen);
      const request = { previous_response_id: plain.id, input: { subject: "Invoices" } };
      const next = await created(await launch(request));
      expect(await rowOf(next.id)).toMatchObject({ modelId, connectionOverrides: null });
    });

    it("never another connection than the one chosen: gone, it is chosen again", async () => {
      const left = await seedIntegrationConnection(ctx, INTEGRATION);
      const lost = { connectionOverrides: { [INTEGRATION]: [crypto.randomUUID()] } };
      const asked = await seedAskingTurn(ctx, agentId, lost);
      for (const refused of [
        await answer(asked.id),
        await post(`/api/agents/${agentId}/run`, {
          previous_response_id: asked.id,
          message: { text: "Monthly" },
        }),
      ]) {
        expect(await refusal(refused)).toMatchObject({
          status: 409,
          code: "missing_integration_connection",
          errors: [
            { field: `integrations.${INTEGRATION}`, code: "override_connection_unavailable" },
          ],
        });
      }
      await expectOpen(asked.id);
      const connection_overrides = { [INTEGRATION]: [left] };
      const run = await created(await answer(asked.id, { ...ANSWER, connection_overrides }));
      expect(await rowOf(run.id)).toMatchObject({ connectionOverrides: connection_overrides });
    });

    describe("the connections it was bound to, though it was launched with none picked", () => {
      type Source = ResolvedConnection["source"];
      /** What binds a run to one connection, for {@link INTEGRATION}. */
      const boundTo = (connectionId: string, source: Source = "fallback_auto") => ({
        resolvedConnections: {
          [INTEGRATION]: [{ connectionId, source, label: "Bound", accountId: "bound" }],
        },
      });
      const boundOf = async (id: string) =>
        (await rowOf(id)).resolvedConnections?.[INTEGRATION]?.map((bound) => bound.connectionId);
      const imposed = (connectionIds: string[], allowAdditionalConnections = false) =>
        db.insert(integrationPins).values({
          spaceId: ctx.defaultSpaceId,
          packageId: agentId,
          integrationId: INTEGRATION,
          userId: null,
          connectionIds,
          allowAdditionalConnections,
        });
      const launched = (body: Record<string, unknown>) =>
        post(`/api/agents/${agentId}/run`, { message: { text: "Monthly" }, ...body });

      it.each(["fallback_auto", "member_pin", "org_default", "schedule_override"] as const)(
        "chosen by %s: by a reply, by a message, and run again",
        async (source) => {
          const kept = await seedIntegrationConnection(ctx, INTEGRATION);
          // Added since: chosen anew, the run would have to be told which one.
          await seedIntegrationConnection(ctx, INTEGRATION);
          const [first, second] = [
            await seedAskingTurn(ctx, agentId, boundTo(kept, source)),
            await seedAskingTurn(ctx, agentId, boundTo(kept, source)),
          ];
          const replied = await created(await answer(first.id));
          const said = await created(await launched({ previous_response_id: second.id }));
          const again = await created(
            await post(`/api/agents/${agentId}/run`, { rerun_from: replied.id }),
          );
          for (const { id } of [replied, said, again]) expect(await boundOf(id)).toEqual([kept]);
        },
      );

      it("gone, another is never taken in its place", async () => {
        const left = await seedIntegrationConnection(ctx, INTEGRATION);
        const asked = await seedAskingTurn(ctx, agentId, boundTo(crypto.randomUUID()));
        for (const refused of [
          await answer(asked.id),
          await launched({ previous_response_id: asked.id }),
        ]) {
          expect(await refusal(refused)).toMatchObject({
            status: 409,
            code: "missing_integration_connection",
            errors: [
              { field: `integrations.${INTEGRATION}`, code: "override_connection_unavailable" },
            ],
          });
        }
        await expectOpen(asked.id);
        const connection_overrides = { [INTEGRATION]: [left] };
        const run = await created(await answer(asked.id, { ...ANSWER, connection_overrides }));
        expect(await boundOf(run.id)).toEqual([left]);
      });

      it("imposed: with what is imposed now, never in its place unsaid", async () => {
        const [kept, other] = [
          await seedIntegrationConnection(ctx, INTEGRATION),
          await seedIntegrationConnection(ctx, INTEGRATION),
        ];
        const ask = () => seedAskingTurn(ctx, agentId, boundTo(kept, "admin_pin"));
        await imposed([kept]);
        expect(await boundOf((await created(await answer((await ask()).id))).id)).toEqual([kept]);

        await db.delete(integrationPins);
        await imposed([other], true);
        expect(await boundOf((await created(await answer((await ask()).id))).id)).toEqual([
          other,
          kept,
        ]);

        await db.delete(integrationPins);
        await imposed([other]);
        const asked = await ask();
        expect(await refusal(await answer(asked.id))).toMatchObject({
          status: 409,
          errors: [{ code: "override_outranked" }],
        });
        await expectOpen(asked.id);
        const connection_overrides = { [INTEGRATION]: [other] };
        const run = await created(await answer(asked.id, { ...ANSWER, connection_overrides }));
        expect(await boundOf(run.id)).toEqual([other]);
      });

      it("none: the one connected since is chosen, as the agent may have asked", async () => {
        const asked = await seedAskingTurn(ctx, agentId, {
          resolvedConnections: { [INTEGRATION]: [] },
        });
        const connected = await seedIntegrationConnection(ctx, INTEGRATION);
        const run = await created(await answer(asked.id));
        expect(await boundOf(run.id)).toEqual([connected]);
      });

      it("for an inline run too", async () => {
        const shadow = await seedInlineAgent({
          orgId: ctx.orgId,
          createdBy: ctx.user.id,
          manifest: inlineAgentManifest([INTEGRATION]) as unknown as AgentManifest,
          prompt: "List.",
        });
        const kept = await seedIntegrationConnection(ctx, INTEGRATION);
        await seedIntegrationConnection(ctx, INTEGRATION);
        const asked = await seedAskingTurn(ctx, shadow, boundTo(kept));
        expect(await boundOf((await created(await answer(asked.id))).id)).toEqual([kept]);
      });
    });

    it("its definition but its input, for an inline run, by whoever may compose one", async () => {
      const shadow = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: {
          ...inlineAgentManifest(),
          input: { schema: { type: "object", properties: { request: { type: "string" } } } },
          _meta: {
            "dev.appstrate/interaction": { message_field: "request", message: {} },
            "dev.appstrate/ui": { color: "blue" },
          },
        } as unknown as AgentManifest,
        prompt: "List the invoices.",
      });
      const asked = await seedAskingTurn(ctx, shadow);
      const run = await created(await answer(asked.id));
      const { packageId } = await rowOf(run.id);
      expect(packageId).not.toBe(shadow);
      const [composed] = await db.select().from(packages).where(eq(packages.id, packageId!));
      expect(composed).toMatchObject({
        ephemeral: true,
        draftContent: "List the invoices.",
        draftManifest: { display_name: "Inline Connection Agent" },
      });
      const { input, _meta } = composed!.draftManifest as Record<string, unknown>;
      expect({ input, _meta }).toEqual({
        input: undefined,
        _meta: {
          "dev.appstrate/interaction": { message: { required: false, attachments: false } },
          "dev.appstrate/ui": { color: "blue" },
        },
      });

      const runner = await memberHolding(ctx, ["agents:run", "runs:read", "runs:cancel"]);
      const theirs = await seedAskingTurn(ctx, shadow, { userId: runner.user.id });
      expect(await refusal(await answer(theirs.id, ANSWER, authHeaders(runner)))).toMatchObject({
        status: 403,
      });
      expect((await read(theirs.id, authHeaders(runner))).question).toMatchObject({
        awaiting: "user",
        can_answer: false,
        can_abandon: true,
      });
    });
  });

  describe("stays open when its answer cannot be launched", () => {
    it("for a connection to choose, a limit reached, or an agent turned off", async () => {
      const connections = [
        await seedIntegrationConnection(ctx, INTEGRATION),
        await seedIntegrationConnection(ctx, INTEGRATION),
      ];
      const asked = await seedAskingTurn(ctx, agentId);
      expect(await refusal(await answer(asked.id))).toMatchObject({
        status: 409,
        code: "missing_integration_connection",
      });
      await expectOpen(asked.id);

      const choosing = { ...ANSWER, connection_overrides: { [INTEGRATION]: [connections[0]] } };
      _setRunLimitsForTesting({ max_concurrent_per_org: 1 });
      const running = await seedTurn(ctx, agentId, { status: "running" });
      expect(await refusal(await answer(asked.id, choosing))).toMatchObject({ status: 429 });
      await db.update(runs).set({ status: "success" }).where(eq(runs.id, running.id));
      await expectOpen(asked.id);

      await deactivatePackage(scope(), agentId);
      expect(await refusal(await answer(asked.id, choosing))).toMatchObject({
        status: 404,
        code: "agent_not_active_in_space",
      });
      await activatePackage(scope(), agentId);
      await expectOpen(asked.id);
      await created(await answer(asked.id, choosing));
    });

    it("for a version or a definition that is gone: it is then abandoned", async () => {
      const asked = await seedAskingTurn(ctx, agentId);
      await db.delete(packageVersions).where(eq(packageVersions.packageId, agentId));
      expect(await refusal(await answer(asked.id))).toMatchObject({ status: 404 });
      expect(await answers(asked.id)).toBe(0);
      expect((await abandon(asked.id)).status).toBe(200);

      const shadow = await seedInlineAgent({
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        manifest: inlineAgentManifest() as unknown as AgentManifest,
        prompt: "List.",
      });
      const purged = await seedAskingTurn(ctx, shadow);
      await db
        .update(packages)
        .set({ createdAt: new Date(Date.now() - 3 * 86_400_000) })
        .where(eq(packages.id, shadow));
      expect(await compactInlineRuns(2)).toMatchObject({ compactedPackages: 1 });
      expect((await read(purged.id)).question).toEqual({
        asked: null,
        answer: null,
        awaiting: "user",
        can_answer: false,
        can_abandon: true,
      });
      expect(await refusal(await answer(purged.id))).toMatchObject({
        status: 409,
        code: "previous_run_context_unavailable",
      });
      expect((await abandon(purged.id)).status).toBe(200);
    });
  });

  describe("whose answer is run again", () => {
    it("is answered the same by the new run, and by nothing else", async () => {
      const asked = await seedAskingTurn(ctx, agentId);
      scriptModel(async () => Response.json({ error: { message: "Down" } }, { status: 400 }));
      const failed = await created(await answer(asked.id));
      expect((await runEnded(failed.id)).status).toBe("failed");
      expect(await refusal(await answer(asked.id))).toMatchObject({ code: "run_already_answered" });

      scriptModel(async () => "Done.");
      const rerun = (body: Record<string, unknown>, headers?: Record<string, string>) =>
        post(`/api/agents/${agentId}/run`, body, headers);
      const again = await created(await rerun({ rerun_from: failed.id }));
      expect(await runEnded(again.id)).toMatchObject({
        status: "success",
        previousRunId: asked.id,
        input: null,
      });
      expect(await openingOf(again.id)).toMatchObject({ parts: [{ response: ANSWER }] });
      expect((await read(asked.id)).answered_by_run_id).toBe(failed.id);
      // The right to run a run again is that of any run.
      const [reader, stranger] = [
        await memberContext(ctx, "admin"),
        await memberHolding(ctx, ["agents:run", "runs:read"]),
      ];
      await created(await rerun({ rerun_from: failed.id }, authHeaders(reader)));
      expect((await rerun({ rerun_from: failed.id }, authHeaders(stranger))).status).toBe(404);
      // An input or a message would be another answer, by either door.
      for (const door of [{ previous_response_id: asked.id }, { rerun_from: failed.id }]) {
        for (const said of [{ input: { subject: "x" } }, { message: { text: "x" } }]) {
          expect(await refusal(await rerun({ ...door, ...said }))).toMatchObject({
            code: "run_already_answered",
          });
        }
      }
    });

    it("of a question that was itself run again waits on its own", async () => {
      const asked = await seedAskingTurn(ctx, agentId, { input: { subject: "Invoices" } });
      const again = await created(
        await post(`/api/agents/${agentId}/run`, { rerun_from: asked.id }),
      );
      expect((await rowOf(again.id)).previousRunId).toBeNull();
      await expectOpen(asked.id);
    });
  });

  describe("abandoned", () => {
    it("ends the wait: cancelled once, all else of the run as it was", async () => {
      const completedAt = new Date("2026-01-05T10:00:00Z");
      const asked = await seedAskingTurn(ctx, agentId, { completedAt, duration: 1200, cost: 0.5 });
      const told: Record<string, unknown>[] = [];
      const spy = {
        manifest: { id: "abandon-spy", name: "Spy", version: "1.0.0" },
        async init() {},
        events: { onRunStatusChange: (params: object) => void told.push({ ...params }) },
      };
      await withModules([...getDiscoveredModules(), spy], async () => {
        const response = await abandon(asked.id);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          id: asked.id,
          status: "cancelled",
          answered: false,
          question: {
            asked: { call_id: "call_ask" },
            awaiting: null,
            can_answer: false,
            can_abandon: false,
          },
        });
        expect(await refusal(await abandon(asked.id))).toMatchObject({
          status: 409,
          code: "not_cancellable",
        });
        await Bun.sleep(0);
      });
      expect(told).toEqual([
        expect.objectContaining({ runId: asked.id, status: "cancelled", duration: 1200 }),
      ]);
      expect(await rowOf(asked.id)).toMatchObject({
        completedAt,
        duration: 1200,
        cost: 0.5,
        error: QUESTION_ABANDONED,
      });
      const audited = await db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.resourceId, asked.id), eq(auditEvents.action, "run.cancelled")));
      expect(audited).toMatchObject([{ before: { status: "input_required" } }]);
      expect(await refusal(await answer(asked.id))).toMatchObject({
        status: 409,
        code: "run_not_awaiting_answer",
      });
      // Continued as any run that ended: the next one is not told of work cut short.
      const next = { previous_response_id: asked.id, input: { subject: "Taxes" } };
      const run = await created(await post(`/api/agents/${agentId}/run`, next));
      expect((await runEnded(run.id)).status).toBe("success");
      expect(bodies.at(-1)).not.toContain("before it ended");
    });

    it("not by the cancel of a response, which has ended", async () => {
      const asked = await seedAskingTurn(ctx, agentId);
      const cancelled = await post(`/api/responses/${asked.id}/cancel`);
      expect(cancelled.status, await cancelled.clone().text()).toBe(200);
      await expectOpen(asked.id);
    });
  });

  it("is read by whoever reads the run, who is told of the answer only if they read it", async () => {
    const asked = await seedAskingTurn(ctx, agentId);
    const colleague = await memberContext(ctx, "admin");
    expect((await read(asked.id, authHeaders(colleague))).question).toMatchObject({
      asked: { call_id: "call_ask" },
      awaiting: "user",
      can_answer: false,
      can_abandon: false,
    });
    const member = await memberHolding(ctx, ["runs:read"]);
    const theirs = await seedAskingTurn(ctx, agentId, { userId: member.user.id });
    const { id } = await seedTurn(ctx, agentId, { previous: theirs });
    // Neither may answer: one is not asked, the other may run no agent.
    expect(await read(theirs.id, authHeaders(member))).toMatchObject({
      answered: true,
      answered_by_run_id: null,
      question: { answer: null, awaiting: null, can_answer: false, can_abandon: false },
    });
    expect((await read(theirs.id)).answered_by_run_id).toBe(id);
  });

  it("may be answered by who may run agents, and abandoned by who may cancel runs", async () => {
    const asked = await seedAskingTurn(ctx, agentId);
    for (const [scope, flags] of [
      ["agents:run", { can_answer: true, can_abandon: false }],
      ["runs:cancel", { can_answer: false, can_abandon: true }],
    ] as const) {
      const { rawKey } = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["runs:read", scope],
      });
      const { question } = await read(asked.id, { Authorization: `Bearer ${rawKey}` });
      expect(question).toMatchObject({ awaiting: "user", ...flags });
    }
  });

  it("of a draft is answered by who may write it, and by them alone said to be", async () => {
    const runner = await memberHolding(ctx, ["agents:run", "agents:read", "runs:read"]);
    const own = { userId: runner.user.id };
    const published = await seedAskingTurn(ctx, agentId, own);
    const drafts = [
      await seedAskingTurn(ctx, agentId, { ...own, versionRef: "draft" }),
      await seedAskingTurn(ctx, agentId, {
        ...own,
        dependencyOverrides: { [INTEGRATION]: "draft" },
      }),
    ];
    const headers = authHeaders(runner);
    for (const { id } of drafts) {
      expect((await read(id, headers)).question).toMatchObject({
        awaiting: "user",
        can_answer: false,
      });
      expect(await refusal(await answer(id, ANSWER, headers))).toMatchObject({
        status: 403,
        code: "draft_not_writable",
      });
    }
    expect((await read(published.id, headers)).question).toMatchObject({ can_answer: true });
    const mine = await seedAskingTurn(ctx, agentId, { versionRef: "draft" });
    await expectOpen(mine.id);
  });

  it("says in every read whether it was answered, by what the reader may not read included", async () => {
    const reader = await memberHolding(ctx, ["runs:read", "agents:read"]);
    const own = { userId: reader.user.id };
    const waiting = await seedAskingTurn(ctx, agentId, own);
    const abandoned = await seedAskingTurn(ctx, agentId, {
      ...own,
      status: "cancelled",
      error: QUESTION_ABANDONED,
    });
    // Continued since, as any run that ended.
    await seedTurn(ctx, agentId, { previous: abandoned });
    const byRun = await seedAskingTurn(ctx, agentId, own);
    await seedTurn(ctx, agentId, { previous: byRun });
    const inChat = await seedAskingTurn(ctx, agentId, own);
    await seedMessage(ctx, agentId, await seedConversation(ctx), {
      ...own,
      previousRunId: inChat.id,
    });

    const headers = authHeaders(reader);
    const get = async (path: string) => (await app.request(path, { headers })).json();
    const list = async (query = "") => {
      const { data } = (await get(`/api/runs${query}`)) as { data: RunBody[] };
      return Object.fromEntries(data.map((run) => [run.id, run]));
    };
    const [whole, projected] = [await list(), await list("?fields=answered")];
    for (const [{ id }, answered] of [
      [waiting, false],
      [abandoned, false],
      [byRun, true],
      [inChat, true],
    ] as const) {
      expect(whole[id]).toMatchObject({ answered, answered_by_run_id: null });
      expect(projected[id]).toEqual({ id, answered } as never);
      expect(await read(id, headers)).toMatchObject({ answered, answered_by_run_id: null });
    }
    // The message is in no list of the reader's: their last run is the one that asked.
    expect(await get(`/api/packages/agents/${agentId}`)).toMatchObject({
      last_run: { id: inChat.id, status: "input_required", answered: true },
    });
  });

  it("asked by a run waits for it, and for its person once the runs of that parent are deleted", async () => {
    const agentOf = async (name: string) => {
      const id = `@${ctx.org.slug}/${name}`;
      await seedAgent({
        id,
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
      });
      await activatePackage(scope(), id);
      return id;
    };
    const deleteRuns = async (id: string) => {
      const headers = authHeaders(ctx);
      const res = await app.request(`/api/agents/${id}/runs`, { method: "DELETE", headers });
      expect(res.status, await res.clone().text()).toBe(200);
    };
    const [rootAgent, parentAgent] = [await agentOf("root"), await agentOf("parent")];
    const root = await seedTurn(ctx, rootAgent);
    const parent = await seedTurn(ctx, parentAgent, { originRunId: root.id, rootRunId: root.id });
    const child = await seedAskingTurn(ctx, agentId, { originRunId: root.id, rootRunId: root.id });
    const deeper = await seedAskingTurn(ctx, agentId, {
      originRunId: parent.id,
      rootRunId: root.id,
    });
    const waits = async (id: string) => (await read(id)).question;
    const forRun = { awaiting: "run", can_answer: false, can_abandon: false };
    const forPerson = { awaiting: "user", can_answer: true, can_abandon: true };
    expect(await waits(child.id)).toMatchObject(forRun);
    expect(await waits(deeper.id)).toMatchObject(forRun);

    await deleteRuns(parentAgent);
    // Still in its tree, whose root did not launch it.
    expect(await rowOf(deeper.id)).toMatchObject({ originRunId: null, rootRunId: root.id });
    expect(await waits(child.id)).toMatchObject(forRun);
    expect(await waits(deeper.id)).toMatchObject(forPerson);
    await created(await answer(deeper.id));

    await deleteRuns(rootAgent);
    expect(await waits(child.id)).toMatchObject(forPerson);
    expect((await abandon(child.id)).status).toBe(200);
  });
});

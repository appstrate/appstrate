// SPDX-License-Identifier: Apache-2.0

/**
 * Who may continue a run that ended on a question, at every door that continues a run, by whoever
 * reaches it, over HTTP, MCP, a run tree and the chat.
 * A refused caller leaves the question open; one who does not read the run is told of none.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { dispatchEnv } from "../../../src/lib/internal-dispatch.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { openingResponse } from "../../../src/services/run-question.ts";
import { _setRunLimitsForTesting, initRunLimits } from "../../../src/services/run-limits.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import type { AgentManifest } from "../../../src/types/index.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { PERIOD, seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import { inlineAgentManifest } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { scriptedRuns, scriptModel, seedScriptedModel } from "../../helpers/scripted-model.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedInlineAgent,
  seedRun,
} from "../../helpers/seed.ts";

const app = getTestApp();

type Overrides = Partial<Parameters<typeof seedRun>[0]>;
interface Caller {
  headers: Record<string, string>;
  /** The run the request comes from, as an in-process dispatch says it. */
  from?: string;
}

const CALLERS = [
  "the person",
  "their API key",
  "an unrelated run of theirs",
  "the launching run",
  "a later run of its exchange",
  "a message of the launching conversation",
  "a message of another conversation",
  "a run of another organization",
  "a colleague who reads every run",
  "a colleague's API key",
  "the end-user",
  "another end-user",
] as const;
type CallerName = (typeof CALLERS)[number];

const PERSON: CallerName[] = [
  "the person",
  "their API key",
  "a message of the launching conversation",
  "a message of another conversation",
];

/** Each kind of asking run, and who may answer it; `hidden`: who does not read it at all. */
const KINDS: Record<string, { allowed: CallerName[]; hidden: CallerName[] }> = {
  "launched for a person": {
    allowed: PERSON,
    hidden: ["the end-user", "another end-user"],
  },
  "launched by a run that was deleted": {
    allowed: PERSON,
    hidden: ["the end-user", "another end-user"],
  },
  "launched for an end-user": { allowed: ["the end-user"], hidden: ["another end-user"] },
  "launched by a run": {
    allowed: ["the launching run", "a later run of its exchange"],
    hidden: ["the end-user", "another end-user"],
  },
  "launched by a conversation": {
    allowed: ["a message of the launching conversation"],
    hidden: ["the end-user", "another end-user"],
  },
};

interface Door {
  inline?: true;
  /** Creates no run. */
  dry?: true;
  ask: (runId: string) => [path: string, body?: Record<string, unknown>];
}

describe("a run that asked", () => {
  let ctx: TestContext;
  let agentId: string;
  let shadowId: string;
  let conversation: string;
  let parent: { id: string };
  let callers: Record<CallerName, Caller>;
  let endUserId: string;
  let restoreSystemPackages: () => void;
  scriptedRuns(() => {
    restoreSystemPackages();
    initRunLimits();
  });

  beforeEach(async () => {
    await truncateAll();
    _setRunLimitsForTesting({ per_org_global_rate_per_min: 10_000 });
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "answers" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    scriptModel(async () => "Done.");
    agentId = await seedServedAgent(ctx, "assistant", {
      fields: {},
      _meta: { "dev.appstrate/interaction": { message: {} } },
    });
    shadowId = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest: inlineAgentManifest() as unknown as AgentManifest,
      prompt: "List.",
    });

    conversation = await seedConversation(ctx);
    // Each asked: a run they launched then opens no message when it ends.
    const asking = { status: "input_required" as const };
    const message = await seedMessage(ctx, null, conversation, asking);
    const elsewhere = await seedMessage(ctx, null, await seedConversation(ctx), asking);
    const running = await seedTurn(ctx, agentId);
    const later = await seedTurn(ctx, agentId, { previous: running });
    const unrelated = await seedTurn(ctx, agentId);
    parent = running;
    const colleague = await memberContext(ctx, "admin");
    const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const abroad = await createTestContext({ orgSlug: "abroad" });
    const foreignId = `@${abroad.org.slug}/assistant`;
    await seedAgent({
      id: foreignId,
      orgId: abroad.orgId,
      homeSpaceId: abroad.defaultSpaceId,
      createdBy: abroad.user.id,
    });
    const foreign = await seedTurn(abroad, foreignId, { userId: ctx.user.id });
    const stranger = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    endUserId = endUser.id;
    const session = authHeaders(ctx);
    const key = await keyOf(ctx.user.id, "runs:read-all", "agents:read");
    const product = await keyOf(ctx.user.id);
    callers = {
      "the person": { headers: session },
      "their API key": { headers: key },
      "an unrelated run of theirs": { headers: session, from: unrelated.id },
      "the launching run": { headers: session, from: running.id },
      "a later run of its exchange": { headers: session, from: later.id },
      "a message of the launching conversation": { headers: session, from: message.id },
      "a message of another conversation": { headers: session, from: elsewhere.id },
      "a run of another organization": { headers: session, from: foreign.id },
      "a colleague who reads every run": { headers: authHeaders(colleague) },
      "a colleague's API key": {
        headers: await keyOf(colleague.user.id, "runs:read-all", "agents:read"),
      },
      "the end-user": { headers: { ...product, "Appstrate-User": endUser.id } },
      "another end-user": { headers: { ...product, "Appstrate-User": stranger.id } },
    };
  });

  async function keyOf(createdBy: string, ...scopes: string[]) {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy,
      scopes: ["agents:run", "agents:write", "runs:read", "runs:cancel", ...scopes],
    });
    return { Authorization: `Bearer ${key.rawKey}`, "X-Space-Id": ctx.defaultSpaceId };
  }

  const launchedAs = (kind: string): Overrides => {
    switch (kind) {
      case "launched for an end-user":
        return { userId: null, endUserId };
      case "launched by a run":
        return { originRunId: parent.id, rootRunId: parent.id };
      case "launched by a run that was deleted":
        return { rootRunId: parent.id };
      case "launched by a conversation":
        return { originChatSessionId: conversation };
      default:
        return {};
    }
  };

  const send = ({ headers, from }: Caller, path: string, body?: Record<string, unknown>) =>
    app.request(
      path,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      from === undefined ? undefined : dispatchEnv({ origin: { runId: from, toolCallId: null } }),
    );

  const continuations = (runId: string) =>
    db.select({ id: runs.id, status: runs.status }).from(runs).where(eq(runs.previousRunId, runId));

  const inlineBody = (runId: string) => ({
    manifest: inlineAgentManifest(),
    prompt: "Monthly.",
    previous_response_id: runId,
  });
  const DOORS: Record<string, Door> = {
    "POST /agents/…/run": {
      ask: (runId) => [
        `/api/agents/${agentId}/run`,
        { previous_response_id: runId, message: { text: "Monthly." } },
      ],
    },
    "POST /responses": {
      ask: (runId) => [
        "/api/responses",
        { model: agentId, previous_response_id: runId, input: "Monthly." },
      ],
    },
    "POST /runs/inline": { inline: true, ask: (id) => ["/api/runs/inline", inlineBody(id)] },
    "POST /runs/inline/validate": {
      inline: true,
      dry: true,
      ask: (id) => ["/api/runs/inline/validate", inlineBody(id)],
    },
    "POST /runs/{id}/answer": {
      ask: (id) => [`/api/runs/${id}/answer`, { answers: [{ choices: ["Monthly"] }] }],
    },
    "POST /runs/{id}/answer, inline": {
      inline: true,
      ask: (id) => [`/api/runs/${id}/answer`, { skipped: true }],
    },
    "POST /runs/{id}/cancel": { dry: true, ask: (id) => [`/api/runs/${id}/cancel`] },
  };

  for (const [doorName, door] of Object.entries(DOORS)) {
    for (const [kind, { allowed, hidden }] of Object.entries(KINDS)) {
      // No end-user composes an inline run: there is none to ask them.
      if (door.inline && kind === "launched for an end-user") continue;
      it(`${doorName}: ${kind}, is answered by whom it waits for alone`, async () => {
        for (const name of CALLERS) {
          if (door.inline && name.endsWith("end-user")) continue;
          const asked = await seedAskingTurn(
            ctx,
            door.inline ? shadowId : agentId,
            launchedAs(kind),
          );
          const res = await send(callers[name], ...door.ask(asked.id));
          const text = await res.text();
          const body = JSON.parse(text) as { code?: string; error?: { code: string } };
          const got = { name, status: res.status, code: body.code ?? body.error?.code };
          const answered = await continuations(asked.id);
          if (allowed.includes(name)) {
            expect(res.ok, `${name}: ${text}`).toBe(true);
            expect(answered, name).toHaveLength(door.dry ? 0 : 1);
          } else {
            expect(got).toEqual(
              hidden.includes(name)
                ? { name, status: 404, code: "not_found" }
                : { name, status: 403, code: "run_answer_not_yours" },
            );
            expect(answered, name).toHaveLength(0);
          }
        }
      }, 30_000);
    }
  }

  /** The runs that continue one another from the one that asked, and the one door still open. */
  const CONTINUED: { by: ("success" | "failed")[]; again?: string }[] = [
    { by: ["success"] },
    { by: ["failed"], again: "POST /responses" },
    { by: ["failed", "success"] },
    { by: ["failed", "failed"] },
  ];
  for (const { by, again } of CONTINUED) {
    it(`continued by a run that ended ${by.join(", then one that ended ")}, is answered: ${
      again ? `${again} alone sends the answer again` : "no door takes another"
    }`, async () => {
      for (const [name, door] of Object.entries(DOORS)) {
        const asked = await seedAskingTurn(ctx, door.inline ? shadowId : agentId);
        let previous: Parameters<typeof seedTurn>[2] = { previous: asked };
        for (const status of by) {
          const first = previous.previous === asked;
          const said = { message: { text: "Monthly.", files: [] }, messageAuthored: true };
          const next = await seedTurn(ctx, asked.packageId!, {
            ...previous,
            status,
            ...(first ? said : {}),
            taskStored: !first,
          });
          if (first) {
            const response = openingResponse({ callId: "call_ask", questions: [PERIOD] });
            await appendTranscriptEntry(ctx, { runId: next.id }, response);
          }
          previous = { previous: next };
        }
        const read = await app.request(`/api/runs/${asked.id}`, { headers: authHeaders(ctx) });
        expect(await read.json(), name).toMatchObject({
          answered: true,
          question: { awaiting: null, can_answer: false, can_abandon: false },
        });
        const res = await send(callers["the person"], ...door.ask(asked.id));
        const body = (await res.json()) as { code?: string; error?: { code: string } };
        expect({ name, ok: res.ok, code: body.code ?? body.error?.code }).toEqual({
          name,
          ok: name === again,
          code: name === again ? undefined : "run_already_answered",
        });
        expect(await continuations(asked.id), name).toHaveLength(name === again ? 2 : 1);
      }
    }, 30_000);
  }
});

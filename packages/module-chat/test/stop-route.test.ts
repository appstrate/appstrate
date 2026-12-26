// SPDX-License-Identifier: Apache-2.0

/**
 * The stop button, end to end on the server side.
 *
 * `POST /api/orgs/:orgId/chat/sessions/:id/stop` ends THE message the conversation is answering, on
 * the replica generating it: here when this process does, over the platform's cancel channel
 * otherwise. A route that stops nothing still answers 204, and generation runs on, billing tokens.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../../apps/api/test/helpers/auth.ts";
import { chatOf } from "../../../apps/api/test/helpers/chat.ts";
import { seedConversation, seedMessage } from "../../../apps/api/test/helpers/message-fixtures.ts";
import { waitUntil } from "../../../apps/api/test/helpers/run-connection-fixtures.ts";
import {
  hang,
  runEnded,
  scriptProvider,
  seedScriptedModel,
} from "../../../apps/api/test/helpers/scripted-model.ts";
import { getPubSub } from "../../../apps/api/src/infra/index.ts";

describe("POST /api/orgs/:orgId/chat/sessions/:id/stop", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let restore: () => void;
  /** The model requests nobody answers, in progress. */
  let waiting: number;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "chatstop" });
    chat = chatOf(ctx);
    await seedScriptedModel(ctx.orgId);
    waiting = 0;
    restore = scriptProvider((_body, signal) => {
      waiting += 1;
      return hang(signal);
    });
  });

  afterEach(() => restore());

  /** Conversations whose answer is being written, each with its message's run. */
  async function answering(count: number): Promise<{ id: string; runId: string }[]> {
    const going = [];
    for (let i = 0; i < count; i += 1) {
      const id = chat.newId();
      going.push({ id, runId: await chat.accepted(id, "raconte") });
    }
    await waitUntil("the model requests", async () => waiting === count);
    return going;
  }

  const stop = async (id: string) =>
    expect((await chat.request(`/sessions/${id}/stop`, "POST")).status).toBe(204);

  const statusOf = async (runId: string) =>
    (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status;

  it("ends the answer of the conversation it names, and of no other", async () => {
    const [stopped, other] = await answering(2);
    await stop(stopped!.id);
    expect((await runEnded(stopped!.runId)).status).toBe("cancelled");
    expect(await statusOf(other!.runId)).toBe("running");
    await stop(other!.id);
    await runEnded(other!.runId);
  });

  it("publishes the stop of a message another replica answers", async () => {
    const id = await seedConversation(ctx);
    const { id: runId } = await seedMessage(ctx, null, id, { status: "running", entries: [] });
    const { promise: published, resolve } = Promise.withResolvers<string>();
    const pubsub = await getPubSub();
    await pubsub.subscribe("runs:cancel", resolve);
    try {
      await stop(id);
      expect(await published).toBe(runId);
    } finally {
      await pubsub.unsubscribe("runs:cancel");
    }
    // Its replica answers: the route closes nothing before that.
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, runId));
  });

  it("is a quiet no-op on a conversation no message is going on in", async () => {
    const idle = await seedConversation(ctx);
    const [live] = await answering(1);
    await stop(idle);
    expect(await statusOf(live!.runId)).toBe("running");
    await stop(live!.id);
    await runEnded(live!.runId);
  });
});

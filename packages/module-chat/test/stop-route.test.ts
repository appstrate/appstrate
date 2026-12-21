// SPDX-License-Identifier: Apache-2.0

/**
 * The stop button, end to end on the server side.
 *
 * `POST /api/orgs/:orgId/chat/sessions/:id/stop` resolves the session's `active_stream_id` and
 * requests the stop of THAT turn, on the replica generating it: here when this process does,
 * over the platform's cancel channel otherwise. A route that stops nothing still answers 204, and
 * generation runs on, billing tokens.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { getTestApp } from "../../../apps/api/test/helpers/app.ts";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  type TestContext,
} from "../../../apps/api/test/helpers/auth.ts";
import { setActiveStream } from "../src/turn-claim.ts";
import { trackTurn } from "../../../apps/api/src/services/run-tracker.ts";
import { getPubSub } from "../../../apps/api/src/infra/index.ts";

import { NO_SKILL_STATUS, UNLIMITED_SCOPE } from "./turn-claim.ts";

const app = getTestApp();

describe("POST /api/orgs/:orgId/chat/sessions/:id/stop", () => {
  let ctx: TestContext;
  const registered: (() => void)[] = [];

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "chatstop" });
  });

  afterEach(() => {
    // The registry is process state, not DB state — `truncateAll` cannot reach it.
    for (const unregister of registered.splice(0)) unregister();
  });

  async function createSession(): Promise<string> {
    const res = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  /** A session with a live producer: stream id marked on the row + registered. */
  async function sessionWithLiveStream(): Promise<{
    sessionId: string;
    controller: AbortController;
  }> {
    const sessionId = await createSession();
    const streamId = `stream_${sessionId}`;
    const controller = new AbortController();
    registered.push(trackTurn(streamId, controller));
    await setActiveStream(sessionId, streamId, UNLIMITED_SCOPE, NO_SKILL_STATUS);
    return { sessionId, controller };
  }

  function stop(sessionId: string) {
    return app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${sessionId}/stop`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
  }

  it("aborts the generation of the stream the session is running", async () => {
    const { sessionId, controller } = await sessionWithLiveStream();
    expect(controller.signal.aborted).toBe(false);

    const res = await stop(sessionId);
    expect(res.status).toBe(204);
    expect(controller.signal.aborted).toBe(true);
  });

  it("aborts only the named session's stream, not another live one", async () => {
    const a = await sessionWithLiveStream();
    const b = await sessionWithLiveStream();

    expect((await stop(a.sessionId)).status).toBe(204);
    expect(a.controller.signal.aborted).toBe(true);
    // The route resolves the stream id from the session it was given — a stop
    // that reached the registry by any other route (e.g. the session id, or
    // "whatever is live") would take this one down too.
    expect(b.controller.signal.aborted).toBe(false);
  });

  it("publishes the stop of a turn another replica generates", async () => {
    const sessionId = await createSession();
    await setActiveStream(sessionId, "stream_elsewhere", UNLIMITED_SCOPE, NO_SKILL_STATUS);
    const { promise: published, resolve } = Promise.withResolvers<string>();
    const pubsub = await getPubSub();
    await pubsub.subscribe("runs:cancel", resolve);
    try {
      expect((await stop(sessionId)).status).toBe(204);
      expect(await published).toBe("stream_elsewhere");
    } finally {
      await pubsub.unsubscribe("runs:cancel");
    }
  });

  it("is a quiet no-op on a session with no turn in flight", async () => {
    // Control: a session that never streamed has no `active_stream_id`. It
    // must answer 204 without reaching into the registry at all.
    const idle = await createSession();
    const live = await sessionWithLiveStream();

    expect((await stop(idle)).status).toBe(204);
    expect(live.controller.signal.aborted).toBe(false);
  });
});

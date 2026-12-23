// SPDX-License-Identifier: Apache-2.0

/**
 * A client of the Responses API that leaves before the end: its run stops with it, unless it was
 * asked for in the background, and nothing goes on listening to a run on its behalf.
 */

import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { db } from "../../helpers/db.ts";
import { applicationClient, gatedAnswer, responsesSuite } from "../../helpers/responses-api.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { hang, runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import {
  _resetShutdownGateForTesting,
  beginShutdownDrain,
} from "../../../src/middleware/shutdown-gate.ts";
import { activePollLoopCount } from "../../../src/services/run-wait.ts";

describe("a client that leaves", () => {
  const api = responsesSuite();

  const theRun = async () => (await db.select().from(runs))[0];

  const listenersGone = () =>
    waitUntil("every wait on a run to end", () => activePollLoopCount() === 0);

  /** A run that stays on its first model request, whose arrival the result awaits. */
  function runThatStays() {
    const asked = Promise.withResolvers<void>();
    scriptModel((_, signal) => {
      asked.resolve();
      return hang(signal);
    });
    return asked.promise;
  }

  it("cancels the run it streams", async () => {
    const answer = gatedAnswer();
    scriptModel(async () => answer.response);
    const stream = await api.client.responses.create({
      model: api.agent,
      input: "Hi",
      stream: true,
    });
    for await (const event of stream) {
      if (event.type === "response.created") answer.write("Hel");
      if (event.type === "response.output_text.delta") break;
    }
    expect((await runEnded((await theRun())!.id)).status).toBe("cancelled");
    await listenersGone();
  });

  it("cancels the run it waits for", async () => {
    const asked = runThatStays();
    const leaving = new AbortController();
    const waiting = api.client.responses.create(
      { model: api.agent, input: "Hi" },
      { signal: leaving.signal },
    );
    waiting.catch(() => {});
    await asked;
    leaving.abort();
    expect((await runEnded((await theRun())!.id)).status).toBe("cancelled");
    await listenersGone();
  });

  it("cancels its run even without the permission to cancel one, as the run is its own request", async () => {
    const asked = runThatStays();
    const client = await applicationClient(api.served, api.ctx, {
      scopes: ["agents:run", "runs:read"],
    });
    const leaving = new AbortController();
    const waiting = client.responses.create(
      { model: api.agent, input: "Hi" },
      { signal: leaving.signal, headers: { "Idempotency-Key": crypto.randomUUID() } },
    );
    waiting.catch(() => {});
    await asked;
    leaving.abort();
    expect((await runEnded((await theRun())!.id)).status).toBe("cancelled");
  });

  it.each([true, false])("leaves a background run going (stream: %p)", async (stream) => {
    const answer = gatedAnswer();
    const asked = Promise.withResolvers<void>();
    scriptModel(async () => {
      asked.resolve();
      return answer.response;
    });
    const created = await api.client.responses.create({
      model: api.agent,
      input: "Hi",
      background: true,
      stream,
    });
    if ("controller" in created) {
      for await (const event of created) if (event.type === "response.created") break;
    }
    await asked.promise;
    await listenersGone();
    const { id } = (await theRun())!;
    expect((await theRun())!.status).toBe("running");
    answer.write("Done.");
    answer.end();
    expect((await runEnded(id)).status).toBe("success");
    expect((await api.client.responses.retrieve(id)).output_text).toBe("Done.");
  });

  it("leaves alone a run that has ended", async () => {
    const response = await api.client.responses.create({ model: api.agent, input: "Hi" });
    await listenersGone();
    const [run] = await db.select().from(runs).where(eq(runs.id, response.id));
    expect(run!.status).toBe("success");
  });

  it("is no client that leaves when the platform itself stops", async () => {
    const asked = runThatStays();
    const leaving = new AbortController();
    const waiting = api.client.responses.create(
      { model: api.agent, input: "Hi" },
      { signal: leaving.signal },
    );
    waiting.catch(() => {});
    await asked;
    const { id } = (await theRun())!;
    beginShutdownDrain();
    try {
      leaving.abort();
      await listenersGone();
      expect((await theRun())!.status).toBe("running");
    } finally {
      _resetShutdownGateForTesting();
    }
    await api.client.responses.cancel(id);
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * Shutdown gate — what the API still answers between SIGTERM and exit.
 *
 * `lib/shutdown.ts` waits for the in-flight runs before it tears the process
 * down. A run can only finish through the API it is being drained from: its
 * inference goes through the metered llm-proxy, its events and its terminal
 * result are POSTed to the run sink. A gate that refuses every mutating
 * request therefore starves exactly the runs the drain is waiting for — the
 * wait can only time out, and the run fails on its next LLM call.
 *
 * The rule under test: while the runs drain, requests on the run-scoped
 * surfaces keep reaching their handler (whose own run token / sink signature
 * decides whether they are served); everything else that mutates — new runs,
 * user writes — is refused. Once the drain window closes the gate refuses the
 * run-scoped surfaces too, so the teardown that follows never answers a run
 * from half-closed infrastructure.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import { sign } from "@appstrate/afps-runtime/events";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedRun } from "../../helpers/seed.ts";
import { signRunToken } from "../../../src/lib/run-token.ts";
import {
  IN_PROCESS_PLATFORM_ORIGIN,
  inProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import {
  beginShutdownDrain,
  endShutdownDrain,
  _resetShutdownGateForTesting,
} from "../../../src/middleware/shutdown-gate.ts";

const app = getTestApp();

const AGENT = "@test/drain-agent";
const RUN_SECRET = "a".repeat(43);
const LLM_PROXY_PATH = "/internal/llm-proxy/openai-completions/v1/chat/completions";

/** A hosted loop's model call: the app re-entered in process, the only way into that mount. */
function postLlmProxy(init: RequestInit): Promise<Response> {
  return inProcessRunTransport().platform(`${IN_PROCESS_PLATFORM_ORIGIN}${LLM_PROXY_PATH}`, {
    method: "POST",
    ...init,
  });
}

/** The type `HttpSink` sends a body in: an event is a CloudEvent, the end of the run plain JSON. */
const sentAs = (body: string) =>
  "specversion" in JSON.parse(body) ? "application/cloudevents+json" : "application/json";

function signedHeaders(body: string): Record<string, string> {
  const headers = sign({
    msgId: `msg_${crypto.randomUUID()}`,
    timestampSec: Math.floor(Date.now() / 1000),
    body,
    secret: RUN_SECRET,
  });
  return { "Content-Type": sentAs(body), ...RUNNER_PROTOCOL_HEADERS, ...headers };
}

function postSigned(path: string, payload: Record<string, unknown>): Promise<Response> {
  const body = JSON.stringify(payload);
  return Promise.resolve(app.request(path, { method: "POST", headers: signedHeaders(body), body }));
}

function progressEvent(runId: string, sequence: number): Record<string, unknown> {
  return {
    specversion: "1.0",
    type: "appstrate.progress",
    source: `/afps/runs/${runId}`,
    id: `msg_${crypto.randomUUID()}`,
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    data: { message: "still working", timestamp: Date.now() },
    sequence,
  };
}

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json().catch(() => ({}))) as { code?: string }).code;
}

describe("shutdown gate", () => {
  let ctx: TestContext;
  let runId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "drain@test.dev", orgSlug: "drain-org" });
    await seedPackage({ orgId: ctx.orgId, id: AGENT, type: "agent" });
    const run = await seedRun({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "running",
      runOrigin: "remote",
      sinkSecretEncrypted: encrypt(RUN_SECRET),
      sinkExpiresAt: new Date(Date.now() + 3_600_000),
      startedAt: new Date(),
      tokenUsage: { input_tokens: 100, output_tokens: 50 },
    });
    runId = run.id;
  });

  afterEach(() => {
    _resetShutdownGateForTesting();
  });

  describe("while in-flight runs drain", () => {
    beforeEach(() => {
      beginShutdownDrain();
    });

    it("ingests a running run's events and its finalize", async () => {
      const event = await postSigned(`/api/runs/${runId}/events`, progressEvent(runId, 1));
      expect(event.status).toBe(200);

      const finalize = await postSigned(`/api/runs/${runId}/events/finalize`, {
        status: "success",
        usage: { input_tokens: 100, output_tokens: 50 },
      });
      expect(finalize.status).toBe(200);

      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.status).toBe("success");
      expect(row?.lastEventSequence).toBe(1);
    });

    it("lets a running run's LLM call through to the proxy", async () => {
      const res = await postLlmProxy({
        headers: {
          authorization: `Bearer ${signRunToken(runId)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "any", messages: [{ role: "user", content: "hi" }] }),
      });

      // The seeded run pins no model, so the proxy itself refuses the call —
      // which is the point: the answer comes from the route, not the gate.
      expect(await errorCode(res)).not.toBe("shutting_down");
      expect(res.status).not.toBe(503);
    });

    it("leaves authentication of the run-scoped surfaces to their routes", async () => {
      const body = JSON.stringify(progressEvent(runId, 1));
      const unsigned = await app.request(`/api/runs/${runId}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      expect(unsigned.status).toBe(401);

      const noToken = await postLlmProxy({
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(noToken.status).toBe(401);
    });

    it("refuses a new run", async () => {
      const launch = await app.request(`/api/agents/${AGENT}/run`, {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: "{}",
      });
      expect(launch.status).toBe(503);
      expect(launch.headers.get("Retry-After")).toBe("5");
      // The retry must not ride the kept-alive connection back to this process.
      expect(launch.headers.get("Connection")).toBe("close");
      expect(await errorCode(launch)).toBe("shutting_down");

      const remote = await app.request("/api/runs/remote", {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: "{}",
      });
      expect(remote.status).toBe(503);
      expect(await errorCode(remote)).toBe("shutting_down");
    });

    it("refuses user writes, including on a run", async () => {
      for (const [method, path] of [
        ["POST", "/api/api-keys"],
        ["POST", `/api/runs/${runId}/cancel`],
        ["PATCH", `/api/runs/${runId}/sink/extend`],
        ["DELETE", `/api/runs/${runId}`],
      ] as const) {
        const res = await app.request(path, {
          method,
          headers: authHeaders(ctx, { "Content-Type": "application/json" }),
          body: "{}",
        });
        expect([method, path, res.status]).toEqual([method, path, 503]);
        expect(await errorCode(res)).toBe("shutting_down");
      }
    });

    it("keeps serving reads", async () => {
      const res = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
    });

    it("answers /health 503 draining, the shape of starting, so a load balancer routes elsewhere", async () => {
      const res = await app.request("/health");
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("5");
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["status", "version"]);
      expect(body.status).toBe("draining");
    });
  });

  it("refuses the run-scoped surfaces once the drain window has closed", async () => {
    beginShutdownDrain();
    endShutdownDrain();

    const event = await postSigned(`/api/runs/${runId}/events`, progressEvent(runId, 1));
    expect(event.status).toBe(503);
    expect(await errorCode(event)).toBe("shutting_down");

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.lastEventSequence).toBe(0);
  });

  it("is transparent until shutdown begins", async () => {
    const event = await postSigned(`/api/runs/${runId}/events`, progressEvent(runId, 1));
    expect(event.status).toBe(200);
    const health = (await (await app.request("/health")).json()) as { status: string };
    expect(health.status).not.toBe("draining");
  });

  it("keeps /health draining once the drain window has closed", async () => {
    beginShutdownDrain();
    endShutdownDrain();
    const res = await app.request("/health");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { status: string }).status).toBe("draining");
  });
});

// SPDX-License-Identifier: Apache-2.0

/** The limits a launch inside the platform puts on a saved agent's loop (`loopLimits`). */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { RunPipelineParams } from "../../../src/services/run-pipeline.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { getPackage } from "../../../src/services/package-catalog.ts";
import { launchRun, savedAgentDefinition } from "../../../src/services/run-launch.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { completionFrame } from "../../../../../e2e/helpers/completion-stream.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { runEnded, scriptModel, seedScriptedModel } from "../../helpers/scripted-model.ts";
import { seedAgent, seedPublishedVersion } from "../../helpers/seed.ts";
import { runTranscript } from "../../helpers/transcript.ts";

describe("a launch's loop limits", () => {
  let ctx: TestContext;
  let agentId: string;
  let transport: ReturnType<typeof inProcessRunTransport>;

  beforeEach(async () => {
    await truncateAll();
    transport = inProcessRunTransport();
    ctx = await createTestContext({ orgSlug: "looplimits" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    agentId = `@${ctx.org.slug}/worker`;
    await seedAgent({
      id: agentId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftContent: "Work.",
      draftManifest: { name: agentId, version: "1.0.0", type: "agent", timeout: 1 },
    });
    await seedPublishedVersion(agentId, "1.0.0");
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, agentId);
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
  });

  async function launch(loopLimits?: RunPipelineParams["loopLimits"]) {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const actor = { type: "user" as const, id: ctx.user.id };
    const definition = await savedAgentDefinition({
      ...scope,
      actor,
      agent: (await getPackage(agentId, ctx.orgId))!,
      overrideVersionLabel: "1.0.0",
      options: {},
    });
    const { runId } = await launchRun(
      {
        caller: { ...scope, actor, resolveFiles: async () => [] },
        payerUserId: ctx.user.id,
        audit: async () => {},
      },
      definition,
      { input: undefined, loopLimits },
    );
    return { runId, row: await runEnded(runId) };
  }

  const steps = async (runId: string, type: string) =>
    (await runTranscript(runId)).filter((entry) => entry.kind === "step" && entry.type === type);
  const lastText = async (runId: string) => {
    const last = (await runTranscript(runId)).findLast(
      (entry) => entry.kind === "message" && entry.role === "assistant",
    );
    return last?.kind === "message" ? JSON.stringify(last.parts) : "";
  };

  it("stop its tools one model call before the last, which answers", async () => {
    const offered: boolean[] = [];
    scriptModel(async (body) => {
      const { tools = [] } = JSON.parse(body) as { tools?: unknown[] };
      offered.push(tools.length > 0);
      return tools.length > 0
        ? { name: "publish_file", arguments: { name: "a.txt", content: "a" } }
        : "What I found so far.";
    });
    const { runId, row } = await launch({ maxModelCalls: 3 });
    expect(offered).toEqual([true, true, false]);
    expect(row).toMatchObject({ status: "success", error: null });
    expect(await lastText(runId)).toContain("What I found so far.");
  });

  /** Writes a sentence, then nothing more until the caller goes away. */
  const writeThenHang = () =>
    scriptModel(async (_, signal) => {
      const frame = completionFrame({ role: "assistant", content: "Half of the answer" });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });

  it("end it normally at its deadline, with what it wrote", async () => {
    writeThenHang();
    const { runId, row } = await launch({ onDeadline: "answer" });
    expect(row).toMatchObject({ status: "success", error: null });
    expect(await lastText(runId)).toContain("Half of the answer");
    expect(await steps(runId, "deadline")).toHaveLength(1);
    expect(await steps(runId, "error")).toEqual([]);
  });

  it("leave the deadline of any other launch a timeout", async () => {
    writeThenHang();
    const { runId, row } = await launch();
    expect(row.status).toBe("timeout");
    expect(await steps(runId, "deadline")).toEqual([]);
  });
});

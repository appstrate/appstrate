// SPDX-License-Identifier: Apache-2.0

/**
 * `start_run` with `previous_response_id`, as a message's bearer and an external client's
 * instance token call it: the run the route would create, and the route's refusals.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import {
  createTestContext,
  memberContext,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import { seedAskingTurn, seedTurn } from "../../../../../test/helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../../../../test/helpers/db.ts";
import { messageHeaders } from "../../../../../test/helpers/message-headers.ts";
import {
  MCP_ACCEPT,
  mintMcpInstanceToken,
  type JsonRpcEnvelope,
} from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import {
  inlineAgentManifest,
  waitForRunPipelineSettled,
} from "../../../../../test/helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../../../../test/helpers/runtime-bound-system-packages.ts";
import { scriptModel, seedScriptedModel } from "../../../../../test/helpers/scripted-model.ts";
import { seedAgent, seedPublishedVersion } from "../../../../../test/helpers/seed.ts";
import { setDefaultModel } from "../../../../services/org-models.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../../services/run-launcher/run-transport.ts";
import { activatePackage } from "../../../../services/space-packages.ts";

const app = getTestApp();
await registerTestPlatformApp();

interface Refused {
  code?: string;
  arguments?: string[];
  status?: number;
  body?: { code: string };
}

describe("MCP start_run with previous_response_id", () => {
  let owner: TestContext;
  /** Runs agents and reads its own runs, not the space's. */
  let operator: TestContext;
  let agentId: string;
  let restoreSystemPackages: () => void;
  let transport: ReturnType<typeof inProcessRunTransport>;

  beforeAll(async () => {
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
  });
  afterAll(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "mcpcontinue" });
    operator = await memberContext(owner, "member", "operator");
    await setDefaultModel(owner.orgId, await seedScriptedModel(owner.orgId));
    agentId = `@${owner.org.slug}/assistant`;
    await seedAgent({ id: agentId, orgId: owner.orgId, createdBy: owner.user.id });
    await seedPublishedVersion(agentId, "1.0.0");
    await activatePackage({ orgId: owner.orgId, spaceId: owner.defaultSpaceId }, agentId);
    transport = inProcessRunTransport();
    scriptModel(async () => "Done.");
  });
  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
  });

  async function startRun(bearer: string, args: Record<string, unknown>) {
    const res = await app.request(`/api/mcp/o/${owner.orgId}/s/${owner.defaultSpaceId}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        Accept: MCP_ACCEPT,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "start_run", arguments: args },
      }),
    });
    const { result } = (await res.json()) as JsonRpcEnvelope;
    const [text] = result!.content as { text: string }[];
    return {
      isError: result!.isError === true,
      payload: JSON.parse(text!.text) as Refused & { id: string },
    };
  }

  const chatBearer = () =>
    messageHeaders(operator, owner.orgId, {
      permissions: [
        "chat:read",
        "chat:write",
        "mcp:read",
        "mcp:invoke",
        "agents:read",
        "agents:run",
        "runs:read",
      ],
      spaceIds: [owner.defaultSpaceId],
      restricted: false,
      originSpaceId: owner.defaultSpaceId,
    }).Authorization!.slice("Bearer ".length);

  const bearers: [string, () => string | Promise<string>][] = [
    ["the chat's bearer", chatBearer],
    ["an MCP instance token", () => mintMcpInstanceToken(app, operator)],
  ];
  for (const [name, mint] of bearers) {
    it(`${name} continues a run its caller reads, and no other`, async () => {
      const bearer = await mint();
      const [scope, agent] = agentId.split("/");
      const continuing = (previous: string) =>
        startRun(bearer, {
          kind: "agent",
          scope,
          name: agent,
          input: { message: "Et ensuite ?" },
          previous_response_id: previous,
        });
      const own = await seedTurn(owner, agentId, { userId: operator.user.id });
      const others = await seedTurn(owner, agentId);

      const { isError, payload } = await continuing(own.id);
      expect(isError, JSON.stringify(payload)).toBe(false);
      const [row] = await db.select().from(runs).where(eq(runs.id, payload.id));
      expect(row).toMatchObject({
        previousRunId: own.id,
        conversationId: own.id,
        userId: operator.user.id,
      });

      const before = await db.$count(runs);
      expect(await continuing(others.id)).toMatchObject({
        isError: true,
        payload: { status: 404, body: { code: "not_found" } },
      });
      const older = await seedTurn(owner, agentId, {
        userId: operator.user.id,
        versionRef: "0.9.0",
      });
      expect(await continuing(older.id)).toMatchObject({
        isError: true,
        payload: {
          status: 409,
          body: {
            code: "previous_run_version_mismatch",
            detail: expect.stringContaining("version=0.9.0"),
          },
        },
      });
      expect(await db.$count(runs)).toBe(before + 1);
    });
  }

  it("answers a run that asked its caller, once, and no run another launched", async () => {
    const bearer = await mintMcpInstanceToken(app, owner);
    const [scope, name] = agentId.split("/");
    const hows = [
      { kind: "agent", scope, name, input: { message: "Par mois." } },
      { kind: "answer", answer: "Par mois." },
    ];
    const answering = (how: (typeof hows)[number], previous: string) =>
      startRun(bearer, { ...how, previous_response_id: previous });
    const parent = await seedTurn(owner, agentId);
    for (const how of hows) {
      const own = await seedAskingTurn(owner, agentId);
      const { isError, payload } = await answering(how, own.id);
      expect(isError, JSON.stringify(payload)).toBe(false);
      for (const again of hows) {
        expect(await answering(again, own.id)).toMatchObject({
          isError: true,
          payload: { status: 409, body: { code: "run_already_answered" } },
        });
      }
      for (const overrides of [
        { userId: operator.user.id },
        { originRunId: parent.id, rootRunId: parent.id },
      ]) {
        const asked = await seedAskingTurn(owner, agentId, overrides);
        expect(await answering(how, asked.id)).toMatchObject({
          isError: true,
          payload: { status: 403, body: { code: "run_answer_not_yours" } },
        });
        expect(await db.$count(runs, eq(runs.previousRunId, asked.id))).toBe(0);
      }
    }
  });

  it("continues an inline run with an inline run, and no saved agent's", async () => {
    const bearer = await mintMcpInstanceToken(app, owner);
    const inline = (previous?: string) =>
      startRun(bearer, {
        kind: "inline",
        manifest: inlineAgentManifest(),
        prompt: "Résume.",
        ...(previous && { previous_response_id: previous }),
      });
    const first = await inline();
    expect(first.isError, JSON.stringify(first.payload)).toBe(false);
    const second = await inline(first.payload.id);
    expect(second.isError, JSON.stringify(second.payload)).toBe(false);
    const [row] = await db.select().from(runs).where(eq(runs.id, second.payload.id));
    expect(row).toMatchObject({
      previousRunId: first.payload.id,
      conversationId: first.payload.id,
    });

    const saved = await seedTurn(owner, agentId);
    expect(await inline(saved.id)).toMatchObject({
      isError: true,
      payload: { status: 409, body: { code: "previous_run_agent_mismatch" } },
    });
    expect(await db.$count(runs)).toBe(3);
  });
});

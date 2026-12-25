// SPDX-License-Identifier: Apache-2.0

/**
 * An agent of the person's launched from their conversation (#2863): its run acts in Appstrate
 * under the conversation's own limits, and what it touches is recorded on the conversation.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, chatSessionSpaces, runs } from "@appstrate/db/schema";
import { APPSTRATE_TOOL_NAMES } from "@appstrate/core/integration";
import { mintMcpLoopbackToken } from "@appstrate/runner-pi/loopback-token";
import { orgPermissions, presetPermissions } from "../../../src/lib/permissions.ts";
import * as platformApp from "../../../src/lib/platform-app.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { seedActingAgent, serveScripts } from "../../helpers/acting-agent.ts";
import { getTestApp } from "../../helpers/app.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { mcpRpc } from "../../helpers/mcp.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { waitForRunPipelineSettled, waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { seedSpace } from "../../helpers/seed.ts";
import { runEnded, seedScriptedModel } from "../../helpers/scripted-model.ts";

const rpc = mcpRpc(getTestApp());
await registerTestPlatformApp();

const ACTING = [...APPSTRATE_TOOL_NAMES].sort();

describe("Appstrate's tools in a run its conversation launched", () => {
  let owner: TestContext;
  let person: TestContext;
  let personal: string;
  let team: string;
  let restoreSystemPackages: () => void;
  let transport: ReturnType<typeof inProcessRunTransport>;

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    owner = await createTestContext({ orgSlug: "acting" });
    await setDefaultModel(owner.orgId, await seedScriptedModel(owner.orgId));
    person = await memberContext(owner, "admin");
    personal = (await ensurePersonalSpaceFor(owner.orgId, person.user.id)).id;
    team = owner.defaultSpaceId;
    transport = inProcessRunTransport();
    await db
      .insert(chatSessions)
      .values({ id: "chs_1", orgId: owner.orgId, userId: person.user.id, spaceId: personal });
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
    restoreSystemPackages();
  });

  const agent = (name: string, home = personal) =>
    seedActingAgent({
      id: `@acting/${name}`,
      orgId: owner.orgId,
      homeSpaceId: home,
      createdBy: person.user.id,
      tools: ["start_run", ...APPSTRATE_TOOL_NAMES],
    });

  /** `start_run` on `@acting/alice`, as a turn of the conversation calls it. */
  async function launchFromChat(turn: { spaceIds: string[]; restricted: boolean }) {
    const token = mintMcpLoopbackToken({
      userId: person.user.id,
      email: person.user.email,
      name: person.user.name,
      orgId: owner.orgId,
      orgRole: "admin",
      permissions: [...new Set([...orgPermissions("admin"), ...presetPermissions("admin")])],
      originSpaceId: personal,
      chatSessionId: "chs_1",
      ...turn,
    });
    const { envelope } = await rpc(
      { Authorization: `Bearer ${token}`, "X-Org-Id": owner.orgId },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "start_run",
          arguments: {
            kind: "agent",
            scope: "@acting",
            name: "alice",
            wait: 0,
            space_id: personal,
          },
        },
      },
    );
    const { id } = envelope.result!.structuredContent as { id: string };
    expect((await runEnded(id)).status).toBe("success");
    return (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
  }

  const recorded = async () =>
    (await db.select().from(chatSessionSpaces)).map(({ spaceId }) => spaceId);

  it("keeps it, and the runs it launches, in the space the conversation is limited to", async () => {
    const turns = serveScripts({
      alice: [
        () => ({
          name: "invoke_operation",
          arguments: { operation_id: "listAgents", space_id: team },
        }),
        () => ({
          name: "start_run",
          arguments: { kind: "agent", scope: "@acting", name: "bob", space_id: team },
        }),
        () => ({
          name: "start_run",
          arguments: { kind: "agent", scope: "@acting", name: "carol" },
        }),
        () => "Fini.",
      ],
      bob: [() => "Jamais lancé."],
      carol: [
        () => ({
          name: "invoke_operation",
          arguments: { operation_id: "listAgents", space_id: team },
        }),
        () => "Fini.",
      ],
    });
    await agent("alice");
    await agent("bob", team);
    await agent("carol");
    const run = await launchFromChat({ spaceIds: [personal], restricted: true });

    expect(run.platformCeiling).toMatchObject({ spaceIds: [personal], chatSessionId: "chs_1" });
    expect(turns.alice![0]!.offered).toEqual(expect.arrayContaining(ACTING));
    const [read, elsewhere] = turns.alice!.at(-1)!.results;
    expect(read).toContain("unknown_space");
    expect(elsewhere).toContain("forbidden");
    expect(turns.bob).toBeUndefined();

    const [child] = await db.select().from(runs).where(eq(runs.originRunId, run.id));
    expect(child!.platformCeiling).toEqual(run.platformCeiling);
    expect(turns.carol![1]!.results[0]).toContain("unknown_space");
    expect(await recorded()).toEqual([]);
  });

  it("runs the acts of one turn together, the space of each recorded before it acts there", async () => {
    const side = (await seedSpace({ orgId: owner.orgId, name: "Side" })).id;
    const act = (space_id: string) => ({
      name: "invoke_operation",
      arguments: { operation_id: "listAgents", space_id },
    });
    const turns = serveScripts({ alice: [() => [act(team), act(side)], () => "Fini."] });
    await agent("alice");

    // Each act is held where it reaches its route until the other one is there too.
    const arrived: { space: string; recorded: string[] }[] = [];
    const dispatchInProcess = platformApp.dispatchInProcess;
    const held = spyOn(platformApp, "dispatchInProcess").mockImplementation(
      async (request, options) => {
        if (new URL(request.url).pathname === "/api/agents") {
          arrived.push({
            space: request.headers.get("x-space-id")!,
            recorded: await recorded(),
          });
          await waitUntil("both acts in flight", () => arrived.length === 2);
        }
        return dispatchInProcess(request, options);
      },
    );
    try {
      const run = await launchFromChat({ spaceIds: [personal, team, side], restricted: false });
      expect(run.platformCeiling).toMatchObject({ spaceIds: null, chatSessionId: "chs_1" });
    } finally {
      held.mockRestore();
    }
    expect(arrived.map(({ space }) => space).sort()).toEqual([team, side].sort());
    for (const { space, recorded } of arrived) expect(recorded).toContain(space);
    for (const result of turns.alice![1]!.results) {
      expect(JSON.parse(result)).toMatchObject({ status: 200 });
    }
  });

  it("records the space of a run it launches elsewhere", async () => {
    serveScripts({
      alice: [
        () => ({
          name: "start_run",
          arguments: { kind: "agent", scope: "@acting", name: "bob", space_id: team },
        }),
        () => "Fini.",
      ],
      bob: [() => "Bonjour."],
    });
    await agent("alice");
    await agent("bob", team);
    await launchFromChat({ spaceIds: [personal, team], restricted: false });
    expect(await recorded()).toEqual([team]);
  });
});

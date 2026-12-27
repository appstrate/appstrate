// SPDX-License-Identifier: Apache-2.0

/**
 * A run that acts in Appstrate as the person it serves (#2863): which launches give an agent
 * Appstrate's own tools, and what they may do. Every loop runs in this process against a scripted
 * model, which is judged by the tools it is offered; every call goes through the MCP endpoint.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { and, eq, ne } from "drizzle-orm";
import {
  API_META_KEY,
  APPSTRATE_TOOL_NAMES,
  PLATFORM_INTEGRATION_ID as PLATFORM,
} from "@appstrate/core/integration";
import {
  integrationConnections,
  organizationMembers,
  packages,
  runs,
  spaceMembers,
  spacePackages,
  spaces,
  type RunPlatformCeiling,
} from "@appstrate/db/schema";
import * as platformApp from "../../../src/lib/platform-app.ts";
import { openRunBearer, type RunBearer } from "../../../src/lib/run-bearer.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import {
  actingSuite,
  launchByMcp,
  seedActingAgent,
  serveScripts,
  type Turn,
} from "../../helpers/acting-agent.ts";
import { getTestApp } from "../../helpers/app.ts";
import { runHeaders, writeSkill } from "../../helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { db } from "../../helpers/db.ts";
import { apiIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { mcpRpc, mintMcpInstanceToken } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { hang, launchInlineRun, runEnded } from "../../helpers/scripted-model.ts";
import {
  seedPackageShare,
  seedPublishedVersion,
  seedSchedule,
  seedSpace,
  seedSpaceMember,
} from "../../helpers/seed.ts";
import { runTranscript, warningSteps } from "../../helpers/transcript.ts";

const app = getTestApp();
await registerTestPlatformApp();

const MANUAL = "## Tools of the Appstrate platform";

describe("Appstrate's tools in a run", () => {
  const acting = actingSuite();
  let owner: TestContext;
  /** An administrator of the organization, whose personal space holds the agent. */
  let person: TestContext;
  let personal: string;
  let team: string;
  let turns: Record<string, Turn[]>;

  beforeEach(() => {
    ({ owner, person, personal, team } = acting);
    turns = {};
  });

  function serve(scripts: Parameters<typeof serveScripts>[0]) {
    turns = serveScripts(scripts);
  }

  const seedAssistant = (
    name: string,
    {
      home = personal,
      by = person,
      ...tools
    }: { home?: string; by?: TestContext; tools?: string[] | "*" } = {},
  ) =>
    seedActingAgent({
      id: `@acting/${name}`,
      orgId: owner.orgId,
      homeSpaceId: home,
      createdBy: by.user.id,
      ...tools,
    });

  function post(ctx: TestContext, space: string, path: string, body: unknown = {}) {
    return app.request(path, {
      method: "POST",
      headers: {
        ...authHeaders({ ...ctx, defaultSpaceId: space }),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  async function launch(
    agentId: string,
    { by = person, space = personal, body = {} as Record<string, unknown> } = {},
  ): Promise<string> {
    const res = await post(by, space, `/api/agents/${agentId}/run`, body);
    const launched = (await res.json()) as { id: string };
    expect({ status: res.status, launched }).toMatchObject({ status: 201 });
    return launched.id;
  }

  const rowOf = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
  const actingTools = (turn: Turn) =>
    turn.offered.filter((name) => (APPSTRATE_TOOL_NAMES as readonly string[]).includes(name));

  async function expectGiven(runId: string, name = "alice") {
    expect((await runEnded(runId)).status).toBe("success");
    expect(actingTools(turns[name]!.at(-1)!).sort()).toEqual([...APPSTRATE_TOOL_NAMES].sort());
    expect(turns[name]!.at(-1)!.body).toContain(MANUAL);
    expect(await warningSteps(runId, "appstrate_tools_not_given")).toEqual([]);
  }

  /** Without them, a run is told nothing of them: only its journal says so, once. */
  async function expectNotGiven(runId: string, { name = "alice", warned = 1 } = {}) {
    expect((await runEnded(runId)).status).toBe("success");
    const seen = turns[name]!.at(-1)!;
    expect(actingTools(seen)).toEqual([]);
    expect(seen.body).not.toContain(MANUAL);
    expect(await warningSteps(runId, "appstrate_tools_not_given")).toHaveLength(warned);
    expect((await rowOf(runId)).platformCeiling).toBeNull();
  }

  describe("which launches give them", () => {
    it("the person's own agent, launched by them in their personal space, a replay and a follow-up too", async () => {
      serve({ alice: [() => "Bonjour."] });
      const agent = await seedAssistant("alice");
      const first = await launch(agent);
      await expectGiven(first);
      expect((await rowOf(first)).platformCeiling).toEqual({
        permissions: null,
        spaceIds: null,
        chatSessionId: null,
      });
      await expectGiven(await launch(agent, { body: { rerun_from: first } }));
      await expectGiven(await launch(agent, { body: { previous_response_id: first } }));
    });

    it("not that agent in a team space it is shared with, whoever launches it there", async () => {
      serve({ alice: [() => "Bonjour."] });
      const agent = await seedAssistant("alice");
      await seedPackageShare(team, agent);
      await activatePackage({ orgId: owner.orgId, spaceId: team }, agent);
      await expectNotGiven(await launch(agent, { space: team }));
      await expectNotGiven(await launch(agent, { by: owner, space: team }));
    });

    it("not someone else's agent shared into the personal space, nor a team's agent", async () => {
      serve({ alice: [() => "Bonjour."], bob: [() => "Bonjour."] });
      const shared = await seedAssistant("bob", { home: team, by: owner });
      await seedPackageShare(personal, shared);
      await activatePackage({ orgId: owner.orgId, spaceId: personal }, shared);
      await expectNotGiven(await launch(shared), { name: "bob" });
      const own = await seedAssistant("alice", { home: team });
      await expectNotGiven(await launch(own, { space: team }));
    });

    it("through the Responses API: a run's own tools, none to an application of the person's", async () => {
      serve({ alice: [() => "Bonjour."] });
      const agent = await seedAssistant("alice");
      const [row] = await db.select().from(packages).where(eq(packages.id, agent));
      const draftManifest = {
        ...(row!.draftManifest as Record<string, unknown>),
        input: { schema: { type: "object", properties: { message: { type: "string" } } } },
      };
      await db.update(packages).set({ draftManifest }).where(eq(packages.id, agent));
      const caller = await launch(agent);
      await runEnded(caller);
      const respond = async (headers: Record<string, string>) => {
        const res = await app.request("/api/responses", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ model: `${agent}@draft`, input: "Bonjour", background: true }),
        });
        const launched = (await res.json()) as { id: string };
        expect({ status: res.status, launched }).toMatchObject({ status: 200 });
        return launched.id;
      };
      await expectNotGiven(await respond(authHeaders({ ...person, defaultSpaceId: personal })));
      await expectGiven(await respond(await runHeaders(person, caller, personal)));
    });

    it("not an inline run, in the personal space all the same", async () => {
      serve({ "Do it now": [() => "Fait."] });
      const id = await launchInlineRun({ ...person, defaultSpaceId: personal }, "Do it now", {
        dependencies: { integrations: { [PLATFORM]: "^1.0.0" } },
        integrations_configuration: { [PLATFORM]: { tools: ["log", "get_me"] } },
      });
      await expectNotGiven(id, { name: "Do it now" });
    });

    for (const [whose, level] of [
      ["an agent", "warn"],
      ["the person's assistant", "info"],
    ] as const) {
      it(`not a schedule of ${whose}, whose run says it once (${level})`, async () => {
        serve({ alice: [() => "Bonjour."] });
        const packageId = await seedAssistant("alice");
        if (level === "info") {
          await db
            .update(spaces)
            .set({ assistantPackageId: packageId })
            .where(eq(spaces.id, personal));
        }
        const schedule = await seedSchedule({
          packageId,
          orgId: owner.orgId,
          spaceId: personal,
          userId: person.user.id,
          input: {},
        });
        await triggerScheduledRun(schedule.id);
        const [run] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
        await expectNotGiven(run!.id);
        expect(await warningSteps(run!.id, "appstrate_tools_not_given")).toMatchObject([{ level }]);
      });
    }

    it("not an MCP client the person connected, nor their role preview", async () => {
      serve({ alice: [() => "Bonjour."] });
      const agent = await seedAssistant("alice");
      const token = await mintMcpInstanceToken(app, person);
      const headers = { Authorization: `Bearer ${token}`, "X-Org-Id": owner.orgId };
      const id = await launchByMcp(mcpRpc(app), headers, agent, personal);
      await expectNotGiven(id);

      const previewed = await app.request(`/api/agents/${agent}/run`, {
        method: "POST",
        headers: {
          ...authHeaders({ ...person, defaultSpaceId: personal }),
          "Content-Type": "application/json",
          "X-View-As": "org_role=admin",
        },
        body: "{}",
      });
      expect(previewed.status).toBeGreaterThanOrEqual(400);
      expect(previewed.status).toBeLessThan(500);
    });

    it("an agent that selects none is told nothing, `*` selecting none", async () => {
      serve({ alice: [() => "Bonjour."], bob: [() => "Bonjour."] });
      await expectNotGiven(await launch(await seedAssistant("alice", { tools: "*" })), {
        warned: 0,
      });
      await expectNotGiven(await launch(await seedAssistant("bob", { tools: ["start_run"] })), {
        name: "bob",
        warned: 0,
      });
      expect(turns.bob!.at(-1)!.body).not.toContain("space_id");
    });

    it("goes on without them, and says so, when their server does not answer", async () => {
      serve({ alice: [() => "Bonjour."] });
      const agent = await seedAssistant("alice");
      const down = spyOn(platformApp, "dispatchInProcess").mockImplementation(async () =>
        Response.json({ code: "not_found" }, { status: 404 }),
      );
      try {
        const id = await launch(agent);
        expect((await runEnded(id)).status).toBe("success");
        expect(actingTools(turns.alice!.at(-1)!)).toEqual([]);
        expect(turns.alice!.at(-1)!.offered).toContain("log");
        expect(await warningSteps(id, "appstrate_tools_unavailable")).toHaveLength(1);
        expect(await warningSteps(id, "appstrate_tools_not_given")).toEqual([]);
      } finally {
        down.mockRestore();
      }
    });
  });

  it("offers only the ones selected, its manual the same from one run to the next", async () => {
    serve({ alice: [() => "Bonjour."] });
    const agent = await seedAssistant("alice", { tools: ["get_me", "search"] });
    await runEnded(await launch(agent));
    await runEnded(await launch(agent));
    const [first, second] = turns.alice!;
    expect(actingTools(first!).sort()).toEqual(["get_me", "search"]);
    expect(first!.offered).not.toContain("log");
    const manualOf = ({ body }: Turn) => {
      const [system] = (JSON.parse(body) as { messages: { content: unknown }[] }).messages;
      const text = JSON.stringify(system);
      return text.slice(text.indexOf(MANUAL), text.indexOf("\\n## ", text.indexOf(MANUAL) + 20));
    };
    expect(manualOf(first!)).toBe(manualOf(second!));
    expect(manualOf(first!)).not.toContain(personal);
  });

  it("creates a space, then acts in it, as the person", async () => {
    let created = "";
    serve({
      alice: [
        () => ({
          name: "invoke_operation",
          arguments: { operation_id: "createSpace", body: { name: "Compta" } },
        }),
        ({ results }) => {
          created = (JSON.parse(results[0]!) as { body: { id: string } }).body.id;
          return {
            name: "invoke_operation",
            arguments: { operation_id: "listAgents", space_id: created },
          };
        },
        () => "C'est fait.",
      ],
    });
    const id = await launch(await seedAssistant("alice"));
    expect((await runEnded(id)).status).toBe("success");
    const [space] = await db.select().from(spaces).where(eq(spaces.id, created));
    expect(space).toMatchObject({ name: "Compta", orgId: owner.orgId, ownerUserId: null });
    expect(JSON.parse(turns.alice!.at(-1)!.results[1]!)).toMatchObject({ status: 200 });
  });

  it("goes without a direct integration call, and says nothing of it, when its selection names one", async () => {
    serve({ alice: [() => "Bonjour."] });
    const tools = ["get_me", "log", "call_integration_tool"];
    const id = await launch(await seedAssistant("alice", { tools }));
    expect((await runEnded(id)).status).toBe("success");
    const { offered, body } = turns.alice![0]!;
    expect(offered).toEqual(expect.arrayContaining(["get_me", "log"]));
    expect(offered).not.toContain("call_integration_tool");
    expect(body).not.toContain("call_integration_tool");
    const told = await runTranscript(id);
    expect(told.filter((entry) => entry.kind === "step" && entry.type === "warning")).toEqual([]);
  });

  it("refuses to save a draft that names a direct integration call, as any unknown tool", async () => {
    const id = await seedAssistant("alice", { tools: ["log", "call_integration_tool"] });
    const headers = authHeaders({ ...person, defaultSpaceId: personal });
    const save = async (tools?: string[]) => {
      const read = await app.request(`/api/packages/agents/${id}`, { headers });
      const { manifest } = (await read.json()) as { manifest: Record<string, unknown> };
      return app.request(`/api/packages/agents/${id}`, {
        method: "PATCH",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "If-Match": read.headers.get("ETag")!,
        },
        body: JSON.stringify({
          manifest: {
            ...manifest,
            schema_version: "0.3",
            display_name: "Alice",
            ...(tools && { integrations_configuration: { [PLATFORM]: { tools } } }),
          },
        }),
      });
    };
    const refused = await save();
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { errors: unknown[] }).errors).toMatchObject([
      { code: "unknown_tool", field: `integrations_configuration.${PLATFORM}.tools` },
    ]);
    expect((await save(["log"])).status).toBe(200);
  });

  describe("the person's rights, read at each call", () => {
    const createSpace = {
      name: "invoke_operation",
      arguments: { operation_id: "createSpace", body: { name: "Compta" } },
    };
    const teamSpaces = () =>
      db
        .select()
        .from(spaces)
        .where(and(eq(spaces.orgId, owner.orgId), eq(spaces.name, "Compta")));

    it("a role lowered during the run is what the next call holds", async () => {
      serve({
        alice: [
          async () => {
            await db
              .update(organizationMembers)
              .set({ role: "member" })
              .where(eq(organizationMembers.userId, person.user.id));
            return createSpace;
          },
          () => "Refusé.",
        ],
      });
      const id = await launch(await seedAssistant("alice"));
      expect((await runEnded(id)).status).toBe("success");
      expect(turns.alice![1]!.results[0]).toMatch(/not_granted|unknown_operation|permission/i);
      expect(await teamSpaces()).toEqual([]);
    });

    it("a member removed during the run reaches nothing more", async () => {
      serve({
        alice: [
          async () => {
            await db
              .delete(organizationMembers)
              .where(eq(organizationMembers.userId, person.user.id));
            return createSpace;
          },
          () => "Refusé.",
        ],
      });
      await runEnded(await launch(await seedAssistant("alice")));
      expect(await teamSpaces()).toEqual([]);
    });
  });

  describe("the runs it launches", () => {
    const callBob = (args: Record<string, unknown> = {}) => ({
      name: "start_run",
      arguments: { kind: "agent", scope: "@acting", name: "bob", ...args },
    });
    const withStart = { tools: ["start_run", "cancel_run", ...APPSTRATE_TOOL_NAMES] };
    const childOf = async (id: string) =>
      (await db.select().from(runs).where(eq(runs.originRunId, id)))[0]!;

    it("hand their ceiling down to the person's own agents, and to no inline child", async () => {
      serve({
        alice: [() => callBob(), () => "Fini."],
        bob: [
          () => ({
            name: "start_run",
            arguments: { kind: "inline", manifest: { display_name: "Tri" }, prompt: "Sort them" },
          }),
          () => "Fini.",
        ],
        "Sort them": [() => "Trié."],
      });
      await seedAssistant("bob", withStart);
      const root = await launch(await seedAssistant("alice", withStart));
      expect((await runEnded(root)).status).toBe("success");
      const child = await childOf(root);
      expect(child.platformCeiling).toEqual((await rowOf(root)).platformCeiling);
      expect(actingTools(turns.bob![0]!)).toHaveLength(APPSTRATE_TOOL_NAMES.length);
      expect((await childOf(child.id)).platformCeiling).toBeNull();
      expect(actingTools(turns["Sort them"]![0]!)).toEqual([]);
    });

    it("run in the space `space_id` names, on that space's agent, in the same tree", async () => {
      const agent = await seedAssistant("bob", { home: team, by: owner });
      serve({
        alice: [() => callBob({ space_id: team }), () => "Fini."],
        bob: [() => "Bonjour de l'équipe."],
      });
      const root = await launch(await seedAssistant("alice", withStart));
      expect((await runEnded(root)).status).toBe("success");
      const child = await childOf(root);
      expect(child).toMatchObject({
        spaceId: team,
        packageId: agent,
        userId: person.user.id,
        rootRunId: root,
        status: "success",
        platformCeiling: null,
      });
      expect(JSON.parse(turns.alice![1]!.results[0]!)).toMatchObject({
        id: child.id,
        done: true,
        result: { message: "Bonjour de l'équipe." },
      });
    });

    it("compose an inline child there with no integration when its manifest names none", async () => {
      serve({
        alice: [
          () => ({
            name: "start_run",
            arguments: {
              kind: "inline",
              space_id: team,
              manifest: { display_name: "Tri" },
              prompt: "Sort them",
            },
          }),
          () => "Fini.",
        ],
        "Sort them": [() => "Trié."],
      });
      const root = await launch(await seedAssistant("alice", withStart));
      await runEnded(root);
      const child = await childOf(root);
      expect(child).toMatchObject({ spaceId: team, rootRunId: root, status: "success" });
      const { offered } = turns["Sort them"]![0]!;
      expect(offered.sort()).toEqual(["log", "publish_file", "read_resource"]);
    });

    it("compose an inline child there with their integrations at most, used as they use them", async () => {
      const [crm, mail] = ["@acting/crm", "@acting/mail"];
      for (const name of [crm, mail]) {
        await seedProxyIntegration(
          owner,
          apiIntegrationManifest({
            name,
            apiCall: { authKey: "primary" },
            auths: { primary: bearerApiKeyAuth(["https://1.1.1.1/**"]) },
          }),
        );
        await db
          .insert(spacePackages)
          .values({ enabled: true, spaceId: personal, packageId: name });
      }
      const account = (label: string) =>
        seedProxyConnection(person, crm, "primary", { token: "t" }, label);
      const [own, other] = [await account("own"), await account("other")];
      await db.update(integrationConnections).set({ spaceId: null });
      const limit = (methods: string[]) => ({ _meta: { [API_META_KEY]: { methods } } });
      const skill = await writeSkill(person, "tri", "Trie par date.", team);
      const child = (
        integrations: Record<string, Record<string, unknown>>,
        more: Record<string, unknown> = {},
        skills: Record<string, string> = {},
      ) => ({
        name: "start_run",
        arguments: {
          kind: "inline",
          space_id: team,
          manifest: {
            display_name: "Tri",
            dependencies: {
              integrations: Object.fromEntries(
                Object.keys(integrations).map((id) => [id, "^1.0.0"]),
              ),
              skills,
            },
            integrations_configuration: integrations,
          },
          prompt: "Sort them",
          ...more,
        },
      });
      serve({
        alice: [
          () => [
            child({ [crm]: {} }, {}, { [skill]: "^1.0.0" }),
            child({ [mail]: {} }),
            child({ [crm]: limit(["POST"]) }),
            child({ [crm]: {} }, { connection_overrides: { [crm]: [other] } }),
          ],
          () => "Fini.",
        ],
        "Sort them": [() => "Trié."],
      });
      const agent = await seedAssistant("alice", withStart);
      const ofAgent = eq(packages.id, agent);
      const [{ manifest }] = (await db
        .select({ manifest: packages.draftManifest })
        .from(packages)
        .where(ofAgent)) as [{ manifest: Record<string, Record<string, unknown>> }];
      const withCrm = {
        ...manifest,
        version: "1.1.0",
        dependencies: {
          integrations: { ...(manifest.dependencies!.integrations as object), [crm]: "^1.0.0" },
        },
        integrations_configuration: {
          ...manifest.integrations_configuration,
          [crm]: { tools: ["api_call"], ...limit(["GET"]) },
        },
      };
      await db.update(packages).set({ draftManifest: withCrm }).where(ofAgent);
      await seedPublishedVersion(agent, "1.1.0");

      const root = await launch(agent, { body: { connection_overrides: { [crm]: [own] } } });
      expect((await runEnded(root)).status).toBe("success");
      const [held, off, wider, elsewhere] = turns.alice![1]!.results;
      expect(held).toContain("Trié.");
      expect(off).toContain("run_tree_integration_not_held");
      expect(off).toContain("say so in your answer");
      expect(wider).toContain("run_tree_api_access_not_held");
      expect(elsewhere).toContain("run_tree_connection_not_held");
      const children = await db.select().from(runs).where(eq(runs.originRunId, root));
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        spaceId: team,
        resolvedConnections: { [crm]: [{ connectionId: own }] },
      });
      const [stored] = await db
        .select({ manifest: packages.draftManifest })
        .from(packages)
        .where(eq(packages.id, children[0]!.packageId!));
      expect(stored!.manifest).toMatchObject({
        integrations_configuration: { [crm]: { tools: ["api_call"], ...limit(["GET"]) } },
      });
    });

    it("wait for a child elsewhere, and cancel it", async () => {
      await seedAssistant("bob", { home: team, by: owner });
      serve({
        alice: [
          () => callBob({ space_id: team, wait: false }),
          async ({ results }) => {
            await waitUntil("the child's turn", () => turns.bob !== undefined);
            const { id } = JSON.parse(results[0]!) as { id: string };
            return { name: "cancel_run", arguments: { run_id: id } };
          },
          () => "Fini.",
        ],
        bob: [({ signal }) => hang(signal)],
      });
      const root = await launch(await seedAssistant("alice", withStart));
      expect((await runEnded(root)).status).toBe("success");
      expect(await runEnded((await childOf(root)).id)).toMatchObject({
        status: "cancelled",
        spaceId: team,
      });
    });

    it("are refused in a space out of the person's reach, one refusal for all", async () => {
      const closed = await seedSpace({ orgId: owner.orgId, name: "Closed", visibility: "private" });
      const watched = await seedSpace({ orgId: owner.orgId, name: "Seen", visibility: "closed" });
      const member = await memberContext(owner, "member");
      const home = (await ensurePersonalSpaceFor(owner.orgId, member.user.id)).id;
      await seedSpaceMember({
        spaceId: watched.id,
        userId: member.user.id,
        presetRole: "viewer",
      });
      const asked = [closed.id, watched.id, "spc_unknown"];
      serve({ alice: [() => asked.map((space_id) => callBob({ space_id })), () => "Fini."] });
      const agent = await seedAssistant("alice", { ...withStart, home, by: member });
      const root = await launch(agent, { by: member, space: home });
      expect((await runEnded(root)).status).toBe("success");
      const refusals = turns.alice![1]!.results.map((text, i) =>
        text.replaceAll(asked[i]!, "<space>"),
      );
      expect(refusals).toHaveLength(3);
      expect(new Set(refusals).size).toBe(1);
      expect(refusals[0]).toContain("forbidden");
      expect(await db.select().from(runs).where(ne(runs.id, root))).toEqual([]);
    });

    it("launched through an operation, hold the same ceiling and name the run they come from", async () => {
      const bob = await seedAssistant("bob");
      serve({
        alice: [
          () => ({
            name: "invoke_operation",
            arguments: {
              operation_id: "runAgent",
              path_params: { scope: "@acting", name: "bob" },
              body: {},
              space_id: personal,
            },
          }),
          () => "Fini.",
        ],
        bob: [() => "Bonjour."],
      });
      const root = await launch(await seedAssistant("alice"));
      await runEnded(root);
      const launched = await childOf(root);
      expect(launched).toMatchObject({
        packageId: bob,
        rootRunId: null,
        spaceId: personal,
        originToolCallId: expect.any(String),
      });
      await expectGiven(launched.id, "bob");
    });
  });

  describe("the credential of its calls", () => {
    const UNLIMITED: RunPlatformCeiling = {
      permissions: null,
      spaceIds: null,
      chatSessionId: null,
    };
    let bearer: RunBearer;

    const open = async (ceiling: Partial<RunPlatformCeiling> = {}) =>
      (bearer = await openRunBearer({
        run: { id: "run_test", ceiling: { ...UNLIMITED, ...ceiling } },
        orgId: owner.orgId,
        spaceId: personal,
        userId: person.user.id,
      }));
    afterEach(() => bearer.close());

    const request = (
      path: string,
      {
        space,
        orgId = owner.orgId,
        ...init
      }: RequestInit & { space?: string; orgId?: string } = {},
    ) =>
      app.request(path, {
        ...init,
        headers: {
          Authorization: bearer.authorization,
          "X-Org-Id": orgId,
          "Content-Type": "application/json",
          ...(space ? { "X-Space-Id": space } : {}),
        },
      });

    it("reads as the person, until it is closed", async () => {
      await open();
      expect((await request("/api/agents", { space: team })).status).toBe(200);
      bearer.close();
      expect((await request("/api/agents", { space: team })).status).toBe(401);
    });

    it("does not leave its organization, whatever others the person belongs to", async () => {
      const elsewhere = await createTestContext({ orgSlug: "other" });
      await db
        .insert(organizationMembers)
        .values({ orgId: elsewhere.orgId, userId: person.user.id, role: "owner" });
      await open();
      const res = await request("/api/agents", {
        orgId: elsewhere.orgId,
        space: elsewhere.defaultSpaceId,
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      const mcp = await request(`/api/mcp/o/${elsewhere.orgId}`, { method: "POST", body: "{}" });
      expect(mcp.status).toBeGreaterThanOrEqual(400);
      expect(mcp.status).toBeLessThan(500);
    });

    it("is refused by a door of the dashboard alone, and by the inference proxy", async () => {
      await open();
      expect((await request("/api/me/invitations")).status).toBe(403);
      const inference = await request("/api/llm-proxy/openai-completions/v1/chat/completions", {
        method: "POST",
        space: personal,
        body: JSON.stringify({ model: "x", messages: [] }),
      });
      expect([401, 403]).toContain(inference.status);
    });

    it("stays under its ceiling: its spaces, and its permissions", async () => {
      await open({ spaceIds: [personal], permissions: ["agents:read"] });
      expect((await request("/api/agents", { space: personal })).status).toBe(200);
      expect((await request("/api/agents", { space: team })).status).toBe(404);
      const created = await request("/api/spaces", {
        method: "POST",
        body: JSON.stringify({ name: "Compta" }),
      });
      expect(created.status).toBe(403);
    });

    it("acts under the role preview its launch was made in, while the person may use it", async () => {
      const create = () =>
        request("/api/spaces", { method: "POST", body: JSON.stringify({ name: "Compta" }) });
      await open();
      expect((await create()).status).toBe(201);
      bearer.close();

      await open({ viewAs: `org_role=member; space=${team}; role=preset:viewer` });
      expect((await create()).status).toBe(403);
      expect((await request("/api/agents", { space: team })).status).toBe(200);
      const deleted = await request("/api/agents/@acting/any/runs", {
        method: "DELETE",
        space: team,
      });
      expect(deleted.status).toBe(403);

      // A preview an ordinary member may not ask for: nothing is reached, their own rights included.
      await db
        .update(organizationMembers)
        .set({ role: "member" })
        .where(eq(organizationMembers.userId, person.user.id));
      expect((await request("/api/agents", { space: personal })).status).toBe(403);
    });

    it("loses a space with the role held there", async () => {
      const side = await seedSpace({ orgId: owner.orgId, name: "Side", visibility: "private" });
      const member = await memberContext(owner, "member");
      const home = (await ensurePersonalSpaceFor(owner.orgId, member.user.id)).id;
      await seedSpaceMember({ spaceId: side.id, userId: member.user.id, presetRole: "admin" });
      bearer = await openRunBearer({
        run: { id: "run_test", ceiling: UNLIMITED },
        orgId: owner.orgId,
        spaceId: home,
        userId: member.user.id,
      });
      expect((await request("/api/agents", { space: side.id })).status).toBe(200);
      await db.delete(spaceMembers).where(eq(spaceMembers.spaceId, side.id));
      expect((await request("/api/agents", { space: side.id })).status).toBe(404);
    });
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * An inline run a request of a loop launches (a chat message, a run holding Appstrate's tools, a run
 * reaching the platform through an integration) holds at most its launcher's integrations, tools,
 * `api_call` limit and accounts, in whatever space; one a person, a key or an application launches
 * holds what it declares.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { integrationConnections, packages, runs, spacePackages } from "@appstrate/db/schema";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "@appstrate/afps-runtime/events";
import {
  API_META_KEY,
  type IntegrationManifest,
  type ResolvedConnectionMap,
} from "@appstrate/core/integration";
import type { ApiAccess } from "@appstrate/core/api-access";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { dispatchEnv, internalDispatchHeader } from "../../../src/lib/internal-dispatch.ts";
import { defaultModel } from "../../../src/services/org-models.ts";
import { holdRunTreeScope, specApiAccess, specTools } from "../../../src/services/run-tree.ts";
import { upsertSpaceDefault } from "../../../src/services/space-integration-defaults-service.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import { assistantOf, runHeaders, writeSkill } from "../../helpers/assistant.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, memberContext, type TestContext } from "../../helpers/auth.ts";
import { seedChat, useChatScript } from "../../helpers/chat.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { db } from "../../helpers/db.ts";
import { startFakeMcpServer, type FakeMcpServer } from "../../helpers/fake-mcp-server.ts";
import { useFakeSandboxBackend } from "../../helpers/fake-sandbox.ts";
import {
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { everyPermission, messageHeaders } from "../../helpers/message-headers.ts";
import { PERIOD } from "../../helpers/conversation-fixtures.ts";
import { askedCall, seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { runEnded } from "../../helpers/scripted-model.ts";
import { insertToolBlocks } from "../../helpers/tool-policy.ts";
import { seedAgent, seedApiKey, seedPublishedVersion } from "../../helpers/seed.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";

const app = getTestApp();

const CRM = "@acme/crm";
const DOCS = "@acme/docs";
const SANDBOX = "@appstrate/sandbox";
const READ: ApiAccess = { methods: ["GET", "HEAD"] };

describe("an inline run launched by a request", () => {
  let ctx: TestContext;
  let team: string;
  let personal: string;
  let chatSessionId: string;
  let messageId: string;
  let crmAccount: string;
  let docsAccount: string;
  let release = () => {};
  let server: FakeMcpServer;
  let restoreEgress: () => void;

  beforeAll(() => {
    restoreEgress = allowLoopbackOAuthEgress();
    server = startFakeMcpServer({ tools: ["search", "write"], bearer: "t" });
  });
  afterAll(() => {
    server.stop();
    restoreEgress();
  });

  beforeEach(async () => {
    let modelId: string;
    ({ ctx, modelId } = await seedChat());
    await defaultModel.setDefault(ctx.orgId, modelId);
    team = ctx.defaultSpaceId;
    const assistant = await assistantOf(ctx);
    personal = assistant.scope.spaceId;
    script(() => "Fini.");

    await place(
      apiIntegrationManifest({
        name: CRM,
        apiCall: { authKey: "primary" },
        auths: { primary: bearerApiKeyAuth(["https://crm.example.com/**"]) },
      }),
    );
    await place(
      remoteIntegrationManifest({
        name: DOCS,
        url: server.url,
        auths: { primary: bearerApiKeyAuth([`${new URL(server.url).origin}/**`]) },
        tools_policy: { search: {}, write: {} },
        allowUndeclaredTools: true,
      }),
    );
    crmAccount = await account(CRM);
    docsAccount = await account(DOCS);

    chatSessionId = await seedConversation(ctx, { spaceId: personal });
    messageId = (await seedMessage(ctx, assistant.packageId, chatSessionId, { status: "running" }))
      .id;
  });
  afterEach(async () => {
    release();
    release = () => {};
    await settled();
  });
  // Its own hook puts the provider back: after the one above, which waits for the runs.
  const script = useChatScript();

  /** The runs launched have ended, the message, a row no loop answers, first. */
  async function settled() {
    await db.update(runs).set({ status: "success" }).where(eq(runs.id, messageId));
    await waitForRunPipelineSettled();
  }

  /** Switched on in the person's own space and in the team's. */
  async function place(manifest: IntegrationManifest) {
    await seedProxyIntegration(ctx, manifest);
    await db
      .insert(spacePackages)
      .values({ enabled: true, spaceId: personal, packageId: manifest.name });
  }

  /** An account of the person's, usable in all their spaces, or in `only`. */
  async function account(
    integrationId: string,
    label = "own",
    only: string | null = null,
    authKey = "primary",
  ) {
    const id = await seedProxyConnection(ctx, integrationId, authKey, { token: "t" }, label);
    await db
      .update(integrationConnections)
      .set({ spaceId: only })
      .where(eq(integrationConnections.id, id));
    return id;
  }

  const spec = (
    integrationId: string,
    toolAllowlist: string[] | undefined,
    more: Partial<IntegrationSpawnSpec> = {},
  ): IntegrationSpawnSpec => ({
    integrationId,
    namespace: integrationId,
    sourceKind: "remote",
    manifest: { name: integrationId, version: "1.0.0" },
    spawnEnv: {},
    ...(toolAllowlist ? { toolAllowlist } : {}),
    ...more,
  });
  const apiSpec = (apiAccess?: ApiAccess) =>
    spec(CRM, ["api_call"], {
      sourceKind: "none",
      apiCalls: [
        {
          authKey: "primary",
          toolName: "api_call",
          authorizedUris: ["https://crm.example.com/**"],
          ...(apiAccess ? { apiAccess } : {}),
        },
      ] as unknown as IntegrationSpawnSpec["apiCalls"],
    });
  const boundTo = (connectionId: string): ResolvedConnectionMap[string] => [
    { connectionId, source: "member_pin", label: "own", accountId: "own" },
  ];

  /** What the message holds of its integrations, each bound to the person's account. */
  function holds(
    specs: IntegrationSpawnSpec[],
    connections: ResolvedConnectionMap = {
      [CRM]: boundTo(crmAccount),
      [DOCS]: boundTo(docsAccount),
    },
  ) {
    const held = specs.map(({ integrationId }) => integrationId);
    release();
    release = holdRunTreeScope(messageId, {
      integrationVersions: Object.fromEntries(
        held.map((id) => [id, { version: "1.0.0", source: "version" as const }]),
      ),
      connections: Object.fromEntries(
        Object.entries(connections).filter(([id]) => held.includes(id)),
      ),
      tools: specTools(specs),
      apiAccess: specApiAccess(specs),
      skills: new Set(),
    });
  }

  const manifestOf = (
    integrations: Record<string, Record<string, unknown>>,
    rest: Record<string, unknown> = {},
  ) => ({
    name: "@inline/tri",
    display_name: "Tri",
    version: "0.0.0",
    type: "agent",
    schema_version: "0.2",
    dependencies: {
      integrations: Object.fromEntries(Object.keys(integrations).map((id) => [id, "^1.0.0"])),
      ...(rest.skills ? { skills: rest.skills } : {}),
    },
    integrations_configuration: integrations,
  });

  type Door = (space: string) => Promise<{
    headers: Record<string, string>;
    env?: ReturnType<typeof dispatchEnv>;
  }>;
  /** The three ways a loop is known by what it sends. */
  const doors: Record<string, Door> = {
    "a chat message": async (space) => ({
      headers: {
        ...messageHeaders(ctx, ctx.orgId, {
          permissions: everyPermission(),
          chatSessionId,
          run: { id: messageId, injectedSkills: { skills: {} } },
        }),
        "X-Space-Id": space,
        ...Object.fromEntries([internalDispatchHeader()]),
      },
      env: dispatchEnv({ pin: { spaceId: space } }),
    }),
    "a run holding Appstrate's tools": async (space) => ({
      headers: await runHeaders(ctx, messageId, space),
      env: dispatchEnv({ pin: { spaceId: space } }),
    }),
    "an integration that points here": async (space) => ({
      headers: authHeaders({ ...ctx, defaultSpaceId: space }),
      env: dispatchEnv({ origin: { runId: messageId, toolCallId: "toolu_1" } }),
    }),
  };
  async function launch(
    door: Door,
    space: string,
    manifest: unknown,
    extra: Record<string, unknown> = {},
    path = "/api/runs/inline",
  ) {
    const { headers, env } = await door(space);
    const response = await app.request(
      path,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ manifest, prompt: "Trie.", ...extra }),
      },
      env,
    );
    const body = (await response.json()) as { id?: string; code?: string; detail?: string };
    return { status: response.status, code: body.code, detail: body.detail ?? "", id: body.id };
  }

  /** What the validation of that launch answers. */
  const validate = (door: Door, space: string, manifest: unknown, extra = {}) =>
    launch(door, space, manifest, extra, "/api/runs/inline/validate");

  /** What the run holds: its row, and the manifest it was launched with. */
  async function launched(id: string | undefined) {
    const [row] = await db
      .select({ connections: runs.resolvedConnections, manifest: packages.draftManifest })
      .from(runs)
      .innerJoin(packages, eq(packages.id, runs.packageId))
      .where(eq(runs.id, id!));
    const { integrations_configuration: configuration } = row!.manifest as {
      integrations_configuration: Record<string, Record<string, unknown>>;
    };
    const accounts = Object.fromEntries(
      Object.entries(row!.connections ?? {}).map(([key, bound]) => [
        key,
        bound.map((c) => c.connectionId),
      ]),
    );
    return { accounts, configuration };
  }
  const limited = (access: ApiAccess) => ({ _meta: { [API_META_KEY]: access } });

  for (const [from, door] of Object.entries(doors)) {
    for (const [where, spaceOf] of [
      ["the person's own space", () => personal],
      ["a team space", () => team],
    ] as const) {
      it(`by ${from}, in ${where}, refuses an integration its launcher lacks, then takes it once added`, async () => {
        holds([spec(DOCS, ["search"])]);
        const manifest = manifestOf({ [CRM]: { tools: ["api_call"] } });
        const refused = await launch(door, spaceOf(), manifest);
        expect(refused).toMatchObject({ status: 403, code: "run_tree_integration_not_held" });
        expect(refused.detail).toContain(CRM);
        expect(refused.detail).toContain("say so in your answer");

        holds([spec(DOCS, ["search"]), apiSpec()]);
        const { status, id } = await launch(door, spaceOf(), manifest);
        expect(status).toBe(201);
        expect((await launched(id)).accounts).toEqual({ [CRM]: [crmAccount] });
      });
    }
  }

  const byMessage = doors["a chat message"]!;

  it("refuses more tools than its launcher's when written, gives it those when left out", async () => {
    holds([spec(DOCS, ["search"])]);
    for (const tools of [["search", "write"], "*"]) {
      const refused = await launch(byMessage, team, manifestOf({ [DOCS]: { tools } }));
      expect(refused).toMatchObject({ status: 403, code: "run_tree_tool_not_held" });
    }
    const { status, id } = await launch(byMessage, team, manifestOf({ [DOCS]: {} }));
    expect(status).toBe(201);
    expect((await launched(id)).configuration[DOCS]).toMatchObject({ tools: ["search"] });
  });

  it("keeps its launcher's api_call limit when left out, and refuses a wider one", async () => {
    holds([apiSpec(READ)]);
    const { status, id } = await launch(
      byMessage,
      team,
      manifestOf({ [CRM]: { tools: ["api_call"], required: true } }),
    );
    expect(status).toBe(201);
    expect((await launched(id)).configuration[CRM]).toMatchObject({
      tools: ["api_call"],
      ...limited(READ),
    });
    const refused = await launch(
      byMessage,
      team,
      manifestOf({ [CRM]: { tools: ["api_call"], ...limited({ methods: ["POST"] }) } }),
    );
    expect(refused).toMatchObject({ status: 403, code: "run_tree_api_access_not_held" });
  });

  it("binds its launcher's account among several, and refuses another", async () => {
    const other = await account(CRM, "other");
    holds([apiSpec()]);
    const manifest = manifestOf({ [CRM]: {} });
    const { status, id } = await launch(byMessage, team, manifest);
    expect(status).toBe(201);
    expect((await launched(id)).accounts).toEqual({ [CRM]: [crmAccount] });
    expect(
      await launch(byMessage, team, manifest, { connection_overrides: { [CRM]: [other] } }),
    ).toMatchObject({ status: 403, code: "run_tree_connection_not_held" });
  });

  it("answered by a loop, is held to what that one holds, and never moves to its account unsaid", async () => {
    const other = await account(CRM, "other");
    holds([apiSpec()]);
    const { id: asked } = await launch(byMessage, team, manifestOf({ [CRM]: {} }), {
      connection_overrides: { [CRM]: [crmAccount] },
    });
    await runEnded(asked!);
    await db.update(runs).set({ status: "input_required" }).where(eq(runs.id, asked!));
    await appendTranscriptEntry(
      { orgId: ctx.orgId },
      { runId: asked! },
      askedCall("call_ask", PERIOD),
    );
    const answer = async ({ headers, env }: Awaited<ReturnType<Door>>, extra = {}) => {
      const response = await app.request(
        `/api/runs/${asked}/answer`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ answers: [{ choices: ["Monthly"] }], ...extra }),
        },
        env,
      );
      return {
        status: response.status,
        ...((await response.json()) as { id?: string; code?: string; detail?: string }),
      };
    };

    holds([spec(DOCS, ["search"])]);
    expect(await answer(await byMessage(team))).toMatchObject({
      status: 403,
      code: "run_tree_integration_not_held",
    });
    holds([apiSpec()], { [CRM]: boundTo(other) });
    for (const picked of [{}, { connection_overrides: { [CRM]: [crmAccount] } }]) {
      const refused = await answer(await byMessage(team), picked);
      expect(refused).toMatchObject({ status: 403, code: "run_tree_connection_not_held" });
      expect(refused.detail).toContain(`\`connection_overrides["${CRM}"]\` = ["${other}"]`);
    }
    const chosen = { connection_overrides: { [CRM]: [other] } };
    const { id: byLoop } = await answer(await byMessage(team), chosen);
    expect((await launched(byLoop)).accounts).toEqual({ [CRM]: [other] });
    await runEnded(byLoop!);

    // Its person's own answer goes on as they launched it.
    await db.delete(runs).where(eq(runs.id, byLoop!));
    const { id: byPerson } = await answer({ headers: authHeaders(ctx) });
    expect((await launched(byPerson)).accounts).toEqual({ [CRM]: [crmAccount] });
  });

  it("is validated as it is launched", async () => {
    await account(CRM, "other");
    holds([apiSpec(READ)]);
    expect(await validate(byMessage, team, manifestOf({ [DOCS]: {} }))).toMatchObject({
      status: 403,
      code: "run_tree_integration_not_held",
    });
    // Several accounts exist: only its launcher's makes the manifest valid.
    const { status, detail } = await validate(byMessage, team, manifestOf({ [CRM]: {} }));
    expect({ status, detail }).toEqual({ status: 200, detail: "" });
    expect(await db.$count(runs)).toBe(1);
  });

  it("takes the sandbox and a skill its launcher lacks", async () => {
    holds([]);
    const sandbox = useFakeSandboxBackend({ tools: { [SANDBOX]: [{ name: "bash" }] } });
    try {
      const skill = await writeSkill(ctx, "tri", "Trie par date.", team);
      const { status, detail } = await launch(
        byMessage,
        team,
        manifestOf({ [SANDBOX]: { tools: ["bash"] } }, { skills: { [skill]: "^1.0.0" } }),
      );
      expect({ status, detail }).toEqual({ status: 201, detail: "" });
    } finally {
      await settled();
      sandbox.close();
    }
  });

  it("refuses a space where its launcher's account cannot be used", async () => {
    const confined = await account(CRM, "confined", personal);
    holds([apiSpec()], { [CRM]: boundTo(confined) });
    const manifest = manifestOf({ [CRM]: {} });
    expect((await launch(byMessage, personal, manifest)).status).toBe(201);
    const refused = await launch(byMessage, team, manifest);
    expect(refused).toMatchObject({ status: 409, code: "missing_integration_connection" });
    expect(refused.detail).toContain(`for ${CRM} is not accessible`);
  });

  it("refuses a space that gives every run another account", async () => {
    const shared = await account(CRM, "shared");
    holds([apiSpec()]);
    await db
      .update(integrationConnections)
      .set({ allTeamSpaces: true })
      .where(eq(integrationConnections.id, shared));
    await upsertSpaceDefault({ orgId: ctx.orgId, spaceId: team }, CRM, {
      connectionIds: [shared],
      enforce: true,
    });
    const refused = await launch(byMessage, team, manifestOf({ [CRM]: {} }));
    expect(refused).toMatchObject({ status: 409, code: "missing_integration_connection" });
    expect(refused.detail).toContain("an enforced org default imposes");
  });

  it("says which tool is in the way when the run's space withholds fewer and none is written", async () => {
    holds([spec(DOCS, undefined, { blockedTools: ["write"] })]);
    const refused = await launch(byMessage, team, manifestOf({ [DOCS]: {} }));
    expect(refused).toMatchObject({ status: 403, code: "run_tree_tool_not_held" });
    expect(refused.detail).toContain(`every tool of '${DOCS}', 'write' among them`);
    expect(refused.detail).toContain("the tools the run needs, without that one");
    expect(refused.detail).not.toContain("selects");
    await insertToolBlocks({ orgId: ctx.orgId, spaceId: team, packageId: DOCS }, ["write"]);
    expect((await launch(byMessage, team, manifestOf({ [DOCS]: {} }))).status).toBe(201);
  });

  it("refuses the account its space gives when its launcher goes without one", async () => {
    const optional = remoteIntegrationManifest({
      name: "@acme/open",
      url: server.url,
      auths: { primary: bearerApiKeyAuth([`${new URL(server.url).origin}/**`]) },
      allowUndeclaredTools: true,
    });
    await place({
      ...optional,
      _meta: {
        ...(optional as { _meta?: Record<string, unknown> })._meta,
        "dev.appstrate/connection": { requirement: "optional" },
      },
    } as IntegrationManifest);
    await account(optional.name, "team", team);
    holds([spec(optional.name, ["search"])], {});
    const refused = await launch(byMessage, team, manifestOf({ [optional.name]: {} }));
    expect(refused).toMatchObject({ status: 403, code: "run_tree_connection_not_held" });
    expect(refused.detail).toContain("launch it in another space");
  });

  it("refuses the integrations of a launcher whose holdings this process does not have", async () => {
    holds([apiSpec()]);
    release();
    expect(await launch(byMessage, personal, manifestOf({ [CRM]: {} }))).toMatchObject({
      status: 409,
      code: "run_tree_parent_not_hosted",
    });
    expect(await validate(byMessage, personal, manifestOf({ [CRM]: {} }))).toMatchObject({
      status: 409,
      code: "run_tree_parent_not_hosted",
    });
    expect((await launch(byMessage, personal, manifestOf({}))).status).toBe(201);
  });

  it("reaches no space of another person", async () => {
    holds([apiSpec()]);
    const member = await memberContext(ctx, "member");
    const { id } = await ensurePersonalSpaceFor(ctx.orgId, member.user.id);
    const { status, code } = await launch(byMessage, id, manifestOf({ [CRM]: {} }));
    expect({ status, code }).toMatchObject({ status: 404 });
  });

  it("is launched on the platform only, when a loop asks for it", async () => {
    holds([apiSpec()]);
    const remote = async (door: Door | null, manifest: Record<string, unknown>) => {
      const { headers, env } = door
        ? await door(team)
        : { headers: authHeaders(ctx), env: undefined };
      const response = await app.request(
        "/api/runs/remote",
        {
          method: "POST",
          headers: {
            ...headers,
            "Content-Type": "application/json",
            [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_VERSION,
          },
          body: JSON.stringify({
            spaceId: team,
            source: {
              kind: "inline",
              manifest,
              prompt: "Trie.",
            },
          }),
        },
        env,
      );
      const { code } = (await response.json()) as { code?: string };
      return { status: response.status, code };
    };
    for (const door of Object.values(doors)) {
      expect(await remote(door, manifestOf({}))).toEqual({ status: 403, code: "forbidden" });
    }
    expect((await remote(null, manifestOf({ [CRM]: { tools: ["api_call"] } }))).status).toBe(201);
    await db.update(runs).set({ status: "success" });
  });

  it("leaves one a person or an API key launches what it declares", async () => {
    holds([]);
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: team,
      createdBy: ctx.user.id,
      scopes: ["agents:run", "agents:write", "integrations:read", "runs:read"],
    });
    const manifest = manifestOf({ [CRM]: { tools: ["api_call"] } });
    for (const headers of [authHeaders(ctx), { Authorization: `Bearer ${key.rawKey}` }]) {
      const { status, detail } = await launch(async () => ({ headers }), team, manifest, {
        connection_overrides: { [CRM]: [crmAccount] },
      });
      expect({ status, detail }).toEqual({ status: 201, detail: "" });
      expect((await validate(async () => ({ headers }), team, manifest)).status).toBe(200);
    }
  });

  it("leaves a saved agent its own integrations, whoever launches it", async () => {
    holds([]);
    const name = "@acme/trieur";
    await seedAgent({
      id: name,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      homeSpaceId: team,
      draftManifest: { ...manifestOf({ [CRM]: { tools: ["api_call"] } }), name, version: "1.0.0" },
    });
    await seedPublishedVersion(name, "1.0.0");
    await db.insert(spacePackages).values({ enabled: true, spaceId: team, packageId: name });
    for (const door of Object.values(doors)) {
      const { headers, env } = await door(team);
      const response = await app.request(
        `/api/agents/${name}/run`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ connection_overrides: { [CRM]: [crmAccount] } }),
        },
        env,
      );
      expect(response.status, await response.clone().text()).toBe(201);
      const { id } = (await response.json()) as { id: string };
      expect((await launched(id)).accounts).toEqual({ [CRM]: [crmAccount] });
    }
  });

  it("is launched again by no agent door", async () => {
    holds([apiSpec()]);
    const { id } = await launch(doors["an integration that points here"]!, team, manifestOf({}));
    const [{ packageId }] = (await db
      .select({ packageId: runs.packageId })
      .from(runs)
      .where(eq(runs.id, id!))) as [{ packageId: string }];
    const response = await app.request(`/api/agents/${packageId}/run`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(404);
  });
});

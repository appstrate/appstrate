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
  PLATFORM_INTEGRATION_ID,
  type IntegrationManifest,
  type ResolvedConnectionMap,
} from "@appstrate/core/integration";
import type { ApiAccess } from "@appstrate/core/api-access";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { dispatchEnv, internalDispatchHeader } from "../../../src/lib/internal-dispatch.ts";
import { defaultModel } from "../../../src/services/org-models.ts";
import { holdRunTreeScope, specApiAccess, specTools } from "../../../src/services/run-tree.ts";
import { upsertSpaceDefault } from "../../../src/services/space-integration-defaults-service.ts";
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
  twoAuthApiIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { everyPermission, messageHeaders } from "../../helpers/message-headers.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { insertToolBlocks } from "../../helpers/tool-policy.ts";
import { seedAgent, seedApiKey, seedPublishedVersion } from "../../helpers/seed.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";

const app = getTestApp();

const CRM = "@acme/crm";
const DOCS = "@acme/docs";
const BOTH = "@acme/both";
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
  async function holds(
    specs: IntegrationSpawnSpec[],
    connections: ResolvedConnectionMap = {
      [CRM]: boundTo(crmAccount),
      [DOCS]: boundTo(docsAccount),
    },
  ) {
    const held = specs.map(({ integrationId }) => integrationId);
    await db
      .update(runs)
      .set({
        resolvedConnections: Object.fromEntries(
          Object.entries(connections).filter(([id]) => held.includes(id)),
        ),
        resolvedIntegrationVersions: Object.fromEntries(
          held.map((id) => [id, { version: "1.0.0", source: "version" as const }]),
        ),
      })
      .where(eq(runs.id, messageId));
    release();
    release = holdRunTreeScope(messageId, {
      tools: specTools(specs),
      apiAccess: specApiAccess(specs),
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
      describe(`by ${from}, in ${where}`, () => {
        it("refuses an integration its launcher lacks, then takes it once it is added", async () => {
          await holds([spec(DOCS, ["search"])]);
          const manifest = manifestOf({ [CRM]: { tools: ["api_call"] } });
          const refused = await launch(door, spaceOf(), manifest);
          expect(refused).toMatchObject({ status: 403, code: "run_tree_integration_not_held" });
          expect(refused.detail).toContain(CRM);
          expect(refused.detail).toContain("say so in your answer");

          await holds([spec(DOCS, ["search"]), apiSpec()]);
          const { status, id } = await launch(door, spaceOf(), manifest);
          expect(status).toBe(201);
          expect((await launched(id)).accounts).toEqual({ [CRM]: [crmAccount] });
        });

        it("refuses more tools than its launcher's when written, gives it those when left out", async () => {
          await holds([spec(DOCS, ["search"])]);
          for (const tools of [["search", "write"], "*"]) {
            const refused = await launch(door, spaceOf(), manifestOf({ [DOCS]: { tools } }));
            expect(refused).toMatchObject({ status: 403, code: "run_tree_tool_not_held" });
          }
          const { status, id } = await launch(door, spaceOf(), manifestOf({ [DOCS]: {} }));
          expect(status).toBe(201);
          expect((await launched(id)).configuration[DOCS]).toMatchObject({ tools: ["search"] });
        });

        it("takes fewer tools than its launcher's", async () => {
          await holds([spec(DOCS, ["search", "write"])]);
          const { status, id } = await launch(
            door,
            spaceOf(),
            manifestOf({ [DOCS]: { tools: ["write"] } }),
          );
          expect(status).toBe(201);
          expect((await launched(id)).configuration[DOCS]).toMatchObject({ tools: ["write"] });
        });

        it("keeps its launcher's api_call limit when left out, and refuses a wider one", async () => {
          await holds([apiSpec(READ)]);
          const { status, id } = await launch(
            door,
            spaceOf(),
            manifestOf({ [CRM]: { tools: ["api_call"], required: true } }),
          );
          expect(status).toBe(201);
          expect((await launched(id)).configuration[CRM]).toMatchObject({
            tools: ["api_call"],
            ...limited(READ),
          });
          const refused = await launch(
            door,
            spaceOf(),
            manifestOf({ [CRM]: { tools: ["api_call"], ...limited({ methods: ["POST"] }) } }),
          );
          expect(refused).toMatchObject({ status: 403, code: "run_tree_api_access_not_held" });
        });

        it("binds its launcher's account among several, and refuses another", async () => {
          const other = await account(CRM, "other");
          await holds([apiSpec()]);
          const manifest = manifestOf({ [CRM]: {} });
          const { status, id } = await launch(door, spaceOf(), manifest);
          expect(status).toBe(201);
          expect((await launched(id)).accounts).toEqual({ [CRM]: [crmAccount] });
          expect(
            await launch(door, spaceOf(), manifest, { connection_overrides: { [CRM]: [other] } }),
          ).toMatchObject({ status: 403, code: "run_tree_connection_not_held" });
        });

        it("is validated as it is launched", async () => {
          const other = await account(CRM, "other");
          type Integrations = Parameters<typeof manifestOf>[0];
          await holds([apiSpec(READ)]);
          const lacking = manifestOf({ [DOCS]: { tools: ["search"] } });
          expect(await validate(door, spaceOf(), lacking)).toMatchObject({
            status: 403,
            code: "run_tree_integration_not_held",
          });
          await holds([spec(DOCS, ["search"]), apiSpec(READ)]);
          const refusals: [string, Integrations, object?][] = [
            ["run_tree_tool_not_held", { [DOCS]: { tools: ["search", "write"] } }],
            [
              "run_tree_api_access_not_held",
              { [CRM]: { tools: ["api_call"], ...limited({ methods: ["POST"] }) } },
            ],
            [
              "run_tree_connection_not_held",
              { [CRM]: {} },
              { connection_overrides: { [CRM]: [other] } },
            ],
          ];
          for (const [code, integrations, extra] of refusals) {
            const manifest = manifestOf(integrations);
            const launchedAs = await launch(door, spaceOf(), manifest, { ...extra });
            expect(launchedAs).toMatchObject({ status: 403, code });
            expect(await validate(door, spaceOf(), manifest, extra)).toEqual(launchedAs);
          }
          // Several accounts exist: only its launcher's makes the manifest valid.
          const within: Integrations[] = [
            { [CRM]: {}, [DOCS]: {} },
            { [DOCS]: { tools: ["search"] } },
          ];
          for (const integrations of within) {
            const { status, detail } = await validate(door, spaceOf(), manifestOf(integrations));
            expect({ status, detail }).toEqual({ status: 200, detail: "" });
          }
          expect(await db.$count(runs)).toBe(1);
        });

        it("takes the sandbox and a skill its launcher lacks", async () => {
          await holds([]);
          const sandbox = useFakeSandboxBackend({ tools: { [SANDBOX]: [{ name: "bash" }] } });
          try {
            const skill = await writeSkill(ctx, "tri", "Trie par date.", spaceOf());
            const { status, detail } = await launch(
              door,
              spaceOf(),
              manifestOf({ [SANDBOX]: { tools: ["bash"] } }, { skills: { [skill]: "^1.0.0" } }),
            );
            expect({ status, detail }).toEqual({ status: 201, detail: "" });
          } finally {
            await settled();
            sandbox.close();
          }
        });
      });
    }
  }

  const byMessage = doors["a chat message"]!;

  it("refuses, saying so, a space where its launcher's account cannot be used", async () => {
    const confined = await account(CRM, "confined", personal);
    await holds([apiSpec()], { [CRM]: boundTo(confined) });
    const manifest = manifestOf({ [CRM]: {} });
    expect((await launch(byMessage, personal, manifest)).status).toBe(201);
    const refused = await launch(byMessage, team, manifest);
    expect(refused).toMatchObject({ status: 403, code: "run_tree_connection_not_held" });
    expect(refused.detail).toContain(`cannot be used in space '${team}'`);
  });

  it("refuses a space that gives every run another account", async () => {
    const shared = await account(CRM, "shared");
    await holds([apiSpec()]);
    await db
      .update(integrationConnections)
      .set({ allTeamSpaces: true })
      .where(eq(integrationConnections.id, shared));
    await upsertSpaceDefault({ orgId: ctx.orgId, spaceId: team }, CRM, {
      connectionIds: [shared],
      enforce: true,
    });
    const refused = await launch(byMessage, team, manifestOf({ [CRM]: {} }));
    expect(refused).toMatchObject({ status: 403, code: "run_tree_connection_not_held" });
    expect(refused.detail).toContain("launch it in another space");
  });

  it("refuses a tool its launcher's space blocks and the run's does not", async () => {
    await holds([spec(DOCS, undefined, { blockedTools: ["write"] })]);
    const refused = await launch(byMessage, team, manifestOf({ [DOCS]: { tools: "*" } }));
    expect(refused).toMatchObject({ status: 403, code: "run_tree_tool_not_held" });
    expect(refused.detail).toContain("'write'");
    expect(
      (await launch(byMessage, team, manifestOf({ [DOCS]: { tools: ["search"] } }))).status,
    ).toBe(201);
  });

  it("says which tool is in the way when the run's space withholds fewer and none is written", async () => {
    await holds([spec(DOCS, undefined, { blockedTools: ["write"] })]);
    const refused = await launch(byMessage, team, manifestOf({ [DOCS]: {} }));
    expect(refused).toMatchObject({ status: 403, code: "run_tree_tool_not_held" });
    expect(refused.detail).toContain(`every tool of '${DOCS}', 'write' among them`);
    expect(refused.detail).toContain("the tools the run needs, without that one");
    expect(refused.detail).not.toContain("selects");
    await insertToolBlocks({ orgId: ctx.orgId, spaceId: team, packageId: DOCS }, ["write"]);
    expect((await launch(byMessage, team, manifestOf({ [DOCS]: {} }))).status).toBe(201);
  });

  it("says that its launcher goes without an account when the run's space has one", async () => {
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
    await holds([spec(optional.name, ["search"])], {});
    const refused = await launch(byMessage, team, manifestOf({ [optional.name]: {} }));
    expect(refused).toMatchObject({ status: 403, code: "run_tree_connection_not_held" });
    expect(refused.detail).toContain("you use this integration without an account");
    expect(refused.detail).not.toContain("to every run");
  });

  it("takes the `api_call` of any of its launcher's accounts, whatever their order", async () => {
    await place({ ...twoAuthApiIntegrationManifest(BOTH), allow_undeclared_tools: true });
    const primary = await account(BOTH);
    const backup = await account(BOTH, "spare", null, "backup");
    const names = ["api_call__primary", "api_call__backup"];
    const on = (authKey: string) =>
      spec(BOTH, undefined, {
        sourceKind: "none",
        hiddenTools: names,
        apiCalls: [{ authKey, toolName: `api_call__${authKey}`, authorizedUris: [] }],
      });
    const bound = { [BOTH]: [...boundTo(primary), ...boundTo(backup)] };
    const only = (id: string) => ({ connection_overrides: { [BOTH]: [id] } });
    for (const specs of [
      [on("primary"), on("backup")],
      [on("backup"), on("primary")],
    ]) {
      await holds(specs, bound);
      for (const [tools, extra] of [
        [["api_call__primary"], only(primary)],
        [["api_call__backup"], only(backup)],
        ["*", only(primary)],
        ["*", only(backup)],
        ["*", {}],
        [undefined, {}],
      ] as const) {
        const manifest = manifestOf({ [BOTH]: tools ? { tools } : {} });
        const { status, detail } = await launch(byMessage, team, manifest, extra);
        expect({ tools, status, detail }).toEqual({ tools, status: 201, detail: "" });
      }
    }
    // One of its accounts gives nothing of the other's.
    await holds([on("primary")], { [BOTH]: boundTo(primary) });
    for (const tools of [["api_call__backup"], "*"]) {
      const manifest = manifestOf({ [BOTH]: { tools } });
      expect(await launch(byMessage, team, manifest, only(backup))).toMatchObject({
        status: 403,
        code: "run_tree_tool_not_held",
      });
    }
  });

  it("tells an assistant to propose what is missing", async () => {
    await holds([spec(PLATFORM_INTEGRATION_ID, ["start_run", "propose_settings"])]);
    const refused = await launch(byMessage, personal, manifestOf({ [CRM]: {} }));
    expect(refused.detail).toContain("appstrate_platform__propose_settings");
  });

  it("refuses the integrations of a launcher whose holdings this process does not have", async () => {
    await holds([apiSpec()]);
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
    await holds([apiSpec()]);
    const member = await memberContext(ctx, "member");
    const { id } = await ensurePersonalSpaceFor(ctx.orgId, member.user.id);
    const { status, code } = await launch(byMessage, id, manifestOf({ [CRM]: {} }));
    expect({ status, code }).toMatchObject({ status: 404 });
  });

  it("gives a run executing outside the platform no integration of the loop that asks for it", async () => {
    await holds([apiSpec()]);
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
    const withCrm = manifestOf({ [CRM]: { tools: ["api_call"] } });
    for (const door of Object.values(doors)) {
      expect(await remote(door, withCrm)).toEqual({
        status: 403,
        code: "run_tree_integration_not_held",
      });
    }
    expect((await remote(byMessage, manifestOf({}))).status).toBe(201);
    expect((await remote(null, withCrm)).status).toBe(201);
    await db.update(runs).set({ status: "success" });
  });

  it("leaves one a person or an API key launches what it declares", async () => {
    await holds([]);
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
    await holds([]);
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
    await holds([apiSpec()]);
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

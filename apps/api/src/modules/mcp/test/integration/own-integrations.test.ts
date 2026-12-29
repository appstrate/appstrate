// SPDX-License-Identifier: Apache-2.0

/**
 * What an agent sees of integrations on the real `/api/mcp/o/:org` endpoint: with the bearer of a
 * run or of a chat message it is offered no direct call, and `search` and `describe` answer with
 * the integrations its person could put on its list. An external client, with a real minted
 * instance token, keeps the direct call and its search (`integration-tools.test.ts`).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { desc, eq } from "drizzle-orm";
import { integrationConnections, organizations, runs } from "@appstrate/db/schema";
import { assistantOf, giveIntegration, runHeaders } from "../../../../../test/helpers/assistant.ts";
import {
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../../../../test/helpers/credential-proxy-fixtures.ts";
import { db, truncateAll } from "../../../../../test/helpers/db.ts";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import {
  apiIntegrationManifest,
  localIntegrationManifest,
  remoteIntegrationManifest,
} from "../../../../../test/helpers/integration-manifests.ts";
import { MCP_ACCEPT, mintMcpInstanceToken } from "../../../../../test/helpers/mcp.ts";
import type { JsonRpcEnvelope } from "../../../../../test/helpers/mcp.ts";
import { seedConversation, seedMessage } from "../../../../../test/helpers/message-fixtures.ts";
import { everyPermission, messageHeaders } from "../../../../../test/helpers/message-headers.ts";
import { ensurePersonalSpaceFor } from "../../../../../test/helpers/personal-space.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import {
  seedAgent,
  seedRun,
  seedSpace,
  seedSpaceMember,
} from "../../../../../test/helpers/seed.ts";
import { snapshotTools, tool } from "../../../../../test/helpers/tool-policy.ts";
import { PLACEHOLDER_ACCOUNT_ID, type IntegrationManifest } from "@appstrate/core/integration";
import { proposeSettingsSchema } from "../../../../services/assistant/change-requests.ts";
import { readConnectToken } from "../../../../services/connect/connect-session.ts";
import { createProposal } from "../../../../services/assistant/proposals.ts";

const app = getTestApp();
await registerTestPlatformApp();

type Item = Record<string, unknown> & {
  id: string;
  tools: unknown[];
  why_no_tool?: string;
};

/** The upstream of every remote integration here: nothing may reach it. */
let upstream: ReturnType<typeof Bun.serve>;
let upstreamHits = 0;

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    fetch: () => {
      upstreamHits += 1;
      return new Response("no", { status: 500 });
    },
  });
});
afterAll(() => void upstream.stop(true));

describe("integrations, for an agent", () => {
  /** A member of the organization, `builder` in its default space, and their personal space. */
  let member: TestContext;
  let owner: TestContext;
  let personal: string;

  beforeEach(async () => {
    await truncateAll();
    upstreamHits = 0;
    owner = await createTestContext({ orgSlug: "acme" });
    member = await memberContext(owner, "member", "builder");
    personal = (await ensurePersonalSpaceFor(member.orgId, member.user.id)).id;
  });

  const auths = { api: bearerApiKeyAuth(["https://api.example.com/**"]) };
  const api = (name: string, displayName: string) =>
    apiIntegrationManifest({ name, displayName, auths, apiCall: { authKey: "api" } });
  const remote = (name: string, displayName: string, withAuth = true) =>
    remoteIntegrationManifest({
      name,
      displayName,
      url: `http://127.0.0.1:${upstream.port}/mcp`,
      allowUndeclaredTools: true,
      ...(withAuth ? { auths } : {}),
    });

  /** A published integration at home in `spaceId`, switched on or off there. */
  const seedIntegration = (manifest: IntegrationManifest, homeSpaceId: string, enabled = true) =>
    seedProxyIntegration(member, manifest, { homeSpaceId, enabled });

  /** A remote one used without an account, every tool of which waits for an approval. */
  async function seedClosed() {
    const url = `http://127.0.0.1:${upstream.port}/mcp`;
    await seedIntegration(remoteIntegrationManifest({ name: "@acme/closed", url }), personal);
    await snapshotTools({ orgId: member.orgId, packageId: "@acme/closed" }, [tool("wipe")]);
  }

  const connect = (id: string, accountId?: string) =>
    seedProxyConnection(
      { ...member, defaultSpaceId: personal },
      id,
      "api",
      { token: "t" },
      accountId,
    );

  /** The headers of a message of `member`, whose assistant has `list`. */
  async function message(
    list: readonly string[] = [],
    limit: { spaceIds?: string[]; permissions?: string[]; originSpaceId?: string } = {},
  ) {
    const { packageId } = await assistantOf(member);
    for (const id of list) await giveIntegration(member, id);
    const chatSessionId = await seedConversation(member);
    const run = await seedMessage(member, packageId, chatSessionId, {
      platformCeiling: {
        permissions: limit.permissions ?? null,
        spaceIds: limit.spaceIds ?? null,
        chatSessionId,
      },
    });
    return messageHeaders(member, member.orgId, {
      permissions: everyPermission(),
      ...limit,
      run: { id: run.id, injectedSkills: { skills: {} } },
    });
  }

  /** The headers of a run of a saved agent `member` launched, on `list`. */
  async function run(list: readonly string[] = []) {
    const agent = await seedAgent({
      id: "@acme/report",
      orgId: member.orgId,
      homeSpaceId: member.defaultSpaceId,
    });
    const { id } = await seedRun({
      packageId: agent.id,
      orgId: member.orgId,
      spaceId: member.defaultSpaceId,
      userId: member.user.id,
      status: "running",
      resolvedIntegrationVersions: Object.fromEntries(
        list.map((id) => [id, { version: "1.0.0", source: "version" as const }]),
      ),
    });
    const { Authorization, "X-Org-Id": org } = await runHeaders(member, id);
    return { Authorization: Authorization!, "X-Org-Id": org! };
  }

  async function mcp(
    headers: Record<string, string>,
    method: string,
    params: Record<string, unknown> = {},
    query = "",
  ) {
    const res = await app.request(`/api/mcp/o/${member.orgId}${query}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", Accept: MCP_ACCEPT },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    return (JSON.parse(text) as JsonRpcEnvelope).result!;
  }

  async function call(
    headers: Record<string, string>,
    name: string,
    args: Record<string, unknown>,
  ) {
    const result = await mcp(headers, "tools/call", { name, arguments: args });
    return {
      isError: Boolean(result.isError),
      data: JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, unknown>,
      result,
    };
  }

  async function search(headers: Record<string, string>, args: Record<string, unknown> = {}) {
    const { data, isError } = await call(headers, "search", {
      kinds: ["integration_tool"],
      ...args,
    });
    expect(isError, JSON.stringify(data)).toBe(false);
    return (data.integration_tools as { total: number; items: Item[] }).items;
  }
  const find = (items: Item[], id: string) => items.find((item) => item.id === id);

  /** What the last message seeded is refused when it proposes `change`; `null`: a card is made. */
  async function refusalOf(change: Record<string, unknown>): Promise<string | null> {
    const [asking] = await db.select().from(runs).orderBy(desc(runs.startedAt)).limit(1);
    return createProposal(
      await assistantOf(member),
      { runId: asking!.id, chatSessionId: asking!.messageSessionId! },
      proposeSettingsSchema.parse({
        changes: [{ kind: "integration", action: "set", ...change }],
        reason: "They asked for it",
      }),
    ).then(
      () => null,
      (err: Error) => err.message,
    );
  }

  const initialize = async (headers: Record<string, string>, query = "") =>
    String(
      (
        await mcp(
          headers,
          "initialize",
          {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
          query,
        )
      ).instructions,
    );
  const listTools = async (headers: Record<string, string>, query = "") =>
    (await mcp(headers, "tools/list", {}, query)).tools as {
      name: string;
      description: string;
      annotations: { openWorldHint: boolean };
      inputSchema: { properties: Record<string, { items?: { enum?: string[] } }> };
    }[];

  describe("the surface each audience is served", () => {
    it("offers a run and a message no direct call, in no tool and in no sentence", async () => {
      for (const [audience, headers, query] of [
        ["run", await run(), ""],
        ["chat", await message(), "?renders_cards=true"],
      ] as const) {
        const tools = await listTools(headers, query);
        const names = tools.map(({ name }) => name);
        expect(names, audience).not.toContain("call_integration_tool");
        expect(names, audience).toContain("invoke_operation");

        const kind = tools.find(({ name }) => name === "search")!;
        expect(kind.inputSchema.properties.kinds!.items!.enum, audience).toContain(
          "integration_tool",
        );
        // Nothing here is read from a third party's server, so nothing filters its catalog.
        expect(kind.inputSchema.properties, audience).not.toHaveProperty("integration");
        expect(kind.annotations.openWorldHint, audience).toBe(false);

        const manual = await initialize(headers, query);
        for (const text of [
          manual,
          ...tools.map((t) => JSON.stringify([t.description, t.inputSchema])),
        ]) {
          expect(text, audience).not.toMatch(
            /call_integration_tool|direct (integration )?(tool )?call/i,
          );
        }
        expect(manual, audience).toContain("only those of your own list");
      }
    });

    it("names no such act for a space in `get_me` either", async () => {
      for (const headers of [await run(), await message()]) {
        const { data } = await call(headers, "get_me", {});
        const spaces = data.spaces as { can: string[] }[];
        expect(spaces.length).toBeGreaterThan(0);
        for (const space of spaces) expect(space.can).not.toContain("call_integration_tools");
      }
    });

    it("keeps it for an external client, `renders_cards` or not", async () => {
      const token = { Authorization: `Bearer ${await mintMcpInstanceToken(app, member)}` };
      for (const query of ["", "?renders_cards=true"]) {
        const tools = await listTools(token, query);
        expect(tools.map(({ name }) => name)).toContain("call_integration_tool");
        const { inputSchema, description } = tools.find(({ name }) => name === "search")!;
        expect(inputSchema.properties).toHaveProperty("integration");
        expect(description).not.toContain("your own list");
        const manual = await initialize(token, query);
        expect(manual).toContain("`call_integration_tool`");
        expect(manual).not.toContain("only those of your own list");
      }
    });
  });

  describe("what a search lists", () => {
    it("tells the list, the switch, the account and the tools of each", async () => {
      await seedIntegration(api("@acme/listed", "Listed"), personal);
      await seedIntegration(api("@acme/off", "Off"), personal, false);
      await seedIntegration(remote("@acme/reachable", "Reachable"), member.defaultSpaceId);
      await seedIntegration(api("@acme/unused", "Unused"), member.defaultSpaceId, false);
      await connect("@acme/listed");
      await seedClosed();
      const items = await search(await message(["@acme/listed"]));

      expect(find(items, "@acme/listed")).toMatchObject({
        display_name: "Listed",
        on_list: true,
        active: true,
        account: "connected",
        tools: ["api_call"],
      });
      expect(find(items, "@acme/off")).toMatchObject({
        on_list: false,
        active: false,
        account: "none",
        tools: ["api_call"],
      });
      // Of the personal space through a team that uses it, placed there by nobody.
      expect(find(items, "@acme/reachable")).toMatchObject({
        on_list: false,
        active: true,
        account: "none",
        tools: [],
      });
      // Off in its team space, it is not of the personal space: the button there answers 404.
      expect(find(items, "@acme/unused")).toBeUndefined();
      // Nothing to call one with.
      expect(JSON.stringify(items)).not.toContain("connection_id");
      // Its tools are known, and none may be proposed.
      expect(find(items, "@acme/closed")).toMatchObject({
        account: "not_needed",
        tools: [],
        pending_approval: 1,
        why_no_tool: expect.stringContaining("approval"),
      });
      expect(upstreamHits).toBe(0);
    });

    it("names the integration recommended in place of one, on that one alone", async () => {
      const old = {
        ...api("@acme/old", "Old"),
        _meta: { "dev.appstrate/replaced-by": { integration: "@acme/new" } },
      };
      await seedIntegration(old, personal);
      await seedIntegration(api("@acme/new", "New"), personal);
      const items = await search(await message());

      expect(find(items, "@acme/old")).toMatchObject({ replaced_by: "@acme/new" });
      expect(find(items, "@acme/new")).not.toHaveProperty("replaced_by");
    });

    it("lists exactly what the activation button of the personal space accepts", async () => {
      const board = await seedSpace({ orgId: member.orgId, name: "Board", visibility: "private" });
      await seedIntegration(api("@acme/off", "Off"), personal, false);
      await seedIntegration(api("@acme/reachable", "Reachable"), member.defaultSpaceId);
      await seedIntegration(api("@acme/unused", "Unused"), member.defaultSpaceId, false);
      await seedIntegration(api("@acme/hidden", "Hidden"), board.id);
      const items = await search(await message());
      for (const id of ["@acme/off", "@acme/reachable", "@acme/unused", "@acme/hidden"]) {
        const pressed = await app.request(`/api/spaces/${personal}/packages`, {
          method: "POST",
          headers: { ...orgOnlyHeaders(member), "Content-Type": "application/json" },
          body: JSON.stringify({ packageId: id }),
        });
        expect(find(items, id) !== undefined, `${id}: ${pressed.status}`).toBe(pressed.ok);
      }
      expect(items.map(({ id }) => id)).toEqual(
        expect.arrayContaining(["@acme/off", "@acme/reachable"]),
      );
    });

    it("lists exactly what a proposal of the assistant accepts, or says the same of it", async () => {
      const board = await seedSpace({ orgId: member.orgId, name: "Board", visibility: "private" });
      const other = await seedSpace({ orgId: member.orgId, name: "Atelier", visibility: "closed" });
      await seedSpaceMember({ spaceId: other.id, userId: member.user.id, presetRole: "builder" });
      await seedIntegration(api("@acme/on", "On"), personal);
      await seedIntegration(api("@acme/off", "Off"), personal, false);
      await seedIntegration(api("@acme/reachable", "Reachable"), member.defaultSpaceId);
      await seedIntegration(api("@acme/elsewhere", "Elsewhere"), other.id);
      await seedIntegration(api("@acme/unused", "Unused"), member.defaultSpaceId, false);
      await seedIntegration(api("@acme/hidden", "Hidden"), board.id);
      await seedIntegration(remote("@acme/unlisted", "Unlisted"), personal, false);
      await seedIntegration(
        { ...localIntegrationManifest({ name: "@acme/box", auths }), tools_policy: undefined },
        personal,
      );
      await seedClosed();
      const ids = [
        ...["on", "off", "reachable", "elsewhere"],
        ...["unused", "hidden", "unlisted", "box", "closed"],
      ];
      const [reading, writing] = [["integrations:read"], ["integrations:connect"]].map((held) =>
        everyPermission().filter((p) => !p.startsWith("integrations:") || held.includes(p)),
      );
      const outcomes: Record<string, string[]> = {};
      for (const [who, limit] of Object.entries({
        unlimited: {},
        "limited to a space": { spaceIds: [member.defaultSpaceId] },
        "reading integrations": { permissions: reading! },
        "not reading them": { permissions: writing! },
      })) {
        const headers = await message([], limit);
        const items = await search(headers);
        outcomes[who] = [];
        for (const id of ids.map((name) => `@acme/${name}`)) {
          const refusal = await refusalOf({ id, tools: ["api_call"] });
          const item = find(items, id);
          const label = `${who}, ${id}: ${refusal}`;
          // Nothing it can give is refused as unknown, and nothing else is accepted.
          expect(refusal?.startsWith("No integration ") ?? false, label).toBe(!item);
          // One it can name no tool of yet is refused for the reason the search gives.
          if (item) {
            expect(refusal === null, label).toBe(item.tools.length > 0);
            if (refusal !== null) expect(refusal, label).toContain(item.why_no_tool!);
          }
          if (refusal === null) outcomes[who].push(id.slice("@acme/".length));
        }
      }
      expect(outcomes).toEqual({
        unlimited: ["on", "off", "reachable", "elsewhere"],
        "limited to a space": ["on", "off", "reachable"],
        "reading integrations": ["on", "off", "reachable", "elsewhere"],
        "not reading them": [],
      });
      expect(upstreamHits).toBe(0);
    });

    it("reads the tools a server last listed, of the person's account before any other", async () => {
      await seedIntegration(remote("@acme/docs", "Docs"), personal);
      const target = { orgId: member.orgId, packageId: "@acme/docs" };
      await snapshotTools(target, [tool("shared_only")]);
      const headers = await message();
      expect(find(await search(headers), "@acme/docs")!.tools).toEqual(["shared_only"]);

      const connectionId = await connect("@acme/docs");
      await snapshotTools(target, [tool("find_page", "Finds a page."), tool("write_page")], {
        connectionId,
      });
      // The tools the words name come first.
      const [docs] = await search(headers, { query: "write" });
      expect(docs).toMatchObject({ id: "@acme/docs", tools: ["write_page", "find_page"] });
      expect(await search(headers, { query: "nothing-like-it" })).toEqual([]);

      const { data } = await call(headers, "describe", {
        kind: "integration_tool",
        id: "@acme/docs",
      });
      expect(data).toMatchObject({
        kind: "integration_tool",
        id: "@acme/docs",
        account: "connected",
        tools: expect.arrayContaining([{ name: "find_page", description: "Finds a page." }]),
      });
      expect(upstreamHits).toBe(0);
    });

    it("leaves out what the person may not see, whoever asks and however it is named", async () => {
      const closed = await seedSpace({
        orgId: member.orgId,
        name: "Board",
        visibility: "private",
      });
      await seedIntegration(api("@acme/hidden", "Hidden"), closed.id);
      await seedIntegration(api("@acme/seen", "Seen"), personal);
      for (const headers of [await message(["@acme/hidden"]), await run(["@acme/hidden"])]) {
        const items = await search(headers);
        expect(find(items, "@acme/hidden")).toBeUndefined();
        expect(find(items, "@acme/seen")).toBeDefined();
        const described = await call(headers, "describe", {
          kind: "integration_tool",
          ids: ["@acme/hidden", "@acme/seen", "@acme/no-such"],
        });
        const [hidden, seen, unknown] = described.data.items as Record<string, unknown>[];
        expect(seen).toMatchObject({ kind: "integration_tool", id: "@acme/seen" });
        // The same answer as for an id that names nothing.
        expect(hidden).toMatchObject({ code: "not_found", kind: "tool_refusal" });
        expect(String(hidden!.error).replace("hidden", "no-such")).toBe(String(unknown!.error));
      }
    });

    it("stays within `limit`, `total` telling the rest", async () => {
      for (const name of ["a", "b", "c"]) {
        await seedIntegration(api(`@acme/${name}`, `Ledger ${name}`), personal);
      }
      const { data } = await call(await message(), "search", {
        kinds: ["integration_tool"],
        query: "ledger",
        limit: 2,
      });
      const section = data.integration_tools as { total: number; items: Item[] };
      expect(section.total).toBe(3);
      expect(section.items.map(({ id }) => id)).toEqual(["@acme/a", "@acme/b"]);
    });
  });

  describe("what it takes to add one", () => {
    it("names the space to connect in, whichever one the conversation was opened in", async () => {
      await seedIntegration(remote("@acme/docs", "Docs"), personal, false);
      const headers = await message([], { originSpaceId: member.defaultSpaceId });
      const { space_id } = find(await search(headers), "@acme/docs")!;
      const path_params = { packageId: "@acme/docs", authKey: "api" };
      const offered = await call(headers, "invoke_operation", {
        operation_id: "initiateIntegrationConnect",
        space_id,
        path_params,
      });
      expect(offered.data).toMatchObject({ status: 200, space: { id: personal } });
      // What the person does on that card.
      const { connect_url } = offered.data.body as { connect_url: string };
      const token = new URL(connect_url).searchParams.get("token")!;
      expect(readConnectToken(token)).toMatchObject({ space_id: personal });
      const connected = await call(headers, "invoke_operation", {
        operation_id: "importIntegrationConnection",
        space_id,
        path_params,
        body: { credentials: { token: "secret" } },
      });
      expect(connected.data).toMatchObject({ status: 200 });
      expect(find(await search(headers), "@acme/docs")!.account).toBe("connected");
    });

    it("names no space to connect in when the conversation is limited to others", async () => {
      await seedIntegration(remote("@acme/docs", "Docs"), personal, false);
      const limited = await message([], { spaceIds: [member.defaultSpaceId] });
      expect(find(await search(limited), "@acme/docs")).not.toHaveProperty("space_id");
      // The card would open in a space the integration is not of.
      const offered = await call(limited, "invoke_operation", {
        operation_id: "initiateIntegrationConnect",
        path_params: { packageId: "@acme/docs", authKey: "api" },
      });
      expect(offered.data).toMatchObject({ status: 404, space: { id: member.defaultSpaceId } });

      // A limit that holds the personal space leaves the card where it serves.
      const within = await message([], { spaceIds: [personal, member.defaultSpaceId] });
      expect(find(await search(within), "@acme/docs")).toMatchObject({ space_id: personal });
    });

    it("tells the state of each account, one to reconnect by its id, to the assistant alone", async () => {
      await seedIntegration(remote("@acme/docs", "Docs"), personal);
      const dead = await connect("@acme/docs", "sales@acme.test");
      await snapshotTools({ orgId: member.orgId, packageId: "@acme/docs" }, [tool("find_page")], {
        connectionId: dead,
      });
      const lost = await connect("@acme/docs", PLACEHOLDER_ACCOUNT_ID);
      await db.update(integrationConnections).set({ needsReconnection: true });
      const headers = await message(["@acme/docs"]);
      const states = [
        { id: dead, label: "sales@acme.test", state: "needs_reconnection" },
        { id: lost, label: PLACEHOLDER_ACCOUNT_ID, state: "to_replace" },
      ];
      const docs = find(await search(headers), "@acme/docs")!;
      const { data } = await call(headers, "describe", {
        kind: "integration_tool",
        id: "@acme/docs",
      });
      for (const told of [docs, data]) {
        // Its tools were listed through an account that no longer answers for them.
        expect(told).toMatchObject({ on_list: true, account: "needs_reconnection", tools: [] });
        expect(told.accounts).toHaveLength(2);
        expect(told.accounts).toEqual(expect.arrayContaining(states));
      }
      const offered = await call(headers, "invoke_operation", {
        operation_id: "initiateIntegrationConnect",
        space_id: docs.space_id,
        path_params: { packageId: "@acme/docs", authKey: "api" },
        body: { connection_id: dead },
      });
      expect(offered.data).toMatchObject({ status: 200, space: { id: personal } });

      const live = await connect("@acme/docs", "support@acme.test");
      const mixed = find(await search(headers), "@acme/docs")!;
      expect(mixed.account).toBe("connected");
      expect(mixed.accounts).toEqual(
        expect.arrayContaining([
          ...states,
          { id: live, label: "support@acme.test", state: "connected" },
        ]),
      );

      // Another agent's run is read by others than the person.
      const seen = find(await search(await run(["@acme/docs"])), "@acme/docs")!;
      expect(seen).toMatchObject({ on_list: true, account: "connected" });
      for (const own of ["accounts", "space_id"]) expect(seen).not.toHaveProperty(own);
    });

    it("refuses the card of a person whose role in their own space gives no agent to run", async () => {
      await seedIntegration(api("@acme/new", "New"), personal);
      await connect("@acme/new");
      await db
        .update(organizations)
        .set({ personalSpacePresetRole: "viewer" })
        .where(eq(organizations.id, member.orgId));
      expect(find(await search(await message()), "@acme/new")).toBeDefined();
      expect(await refusalOf({ id: "@acme/new", tools: ["api_call"] })).toContain("agents:run");
    });

    it("still proposes under a credential that carries less than the person holds", async () => {
      await seedIntegration(api("@acme/new", "New"), personal);
      await connect("@acme/new");
      await message([], { permissions: everyPermission().filter((p) => p !== "agents:run") });
      expect(await refusalOf({ id: "@acme/new", tools: ["api_call"], access: "read" })).toBeNull();
    });
  });
});

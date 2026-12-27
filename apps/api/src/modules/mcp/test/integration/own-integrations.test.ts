// SPDX-License-Identifier: Apache-2.0

/**
 * What an agent sees of integrations on the real `/api/mcp/o/:org` endpoint: with the bearer of a
 * run or of a chat message it is offered no direct call, and `search` and `describe` answer with
 * the integrations its person could put on its list. An external client, with a real minted
 * instance token, keeps the direct call and its search (`integration-tools.test.ts`).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { desc, eq } from "drizzle-orm";
import { integrationConnections, organizations, packages, runs } from "@appstrate/db/schema";
import { assistantOf, runHeaders } from "../../../../../test/helpers/assistant.ts";
import {
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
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
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../../../../test/helpers/seed.ts";
import { snapshotTools, tool } from "../../../../../test/helpers/tool-policy.ts";
import {
  PLACEHOLDER_ACCOUNT_ID,
  PLATFORM_INTEGRATION_ID,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import { proposeSettingsSchema } from "../../../../services/assistant/change-requests.ts";
import { readConnectToken } from "../../../../services/connect/connect-session.ts";
import { createProposal } from "../../../../services/assistant/proposals.ts";
import { holdRunTreeScope } from "../../../../services/run-tree.ts";

const app = getTestApp();
await registerTestPlatformApp();

type Item = Record<string, unknown> & {
  id: string;
  tools: unknown[];
  next_step: string;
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
  const releases: (() => void)[] = [];

  afterEach(() => {
    for (const release of releases.splice(0)) release();
  });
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
  async function seedIntegration(manifest: IntegrationManifest, spaceId: string, enabled = true) {
    await seedPackage({
      id: manifest.name,
      orgId: member.orgId,
      homeSpaceId: spaceId,
      type: "integration",
      draftManifest: manifest,
    });
    await seedPublishedVersion(manifest.name, "1.0.0");
    await seedSpacePackage(spaceId, manifest.name, { enabled });
  }

  const connect = (id: string, accountId?: string) =>
    seedProxyConnection(
      { ...member, defaultSpaceId: personal },
      id,
      "api",
      { token: "t" },
      accountId,
    );

  /** What a loop holds: every tool of each of `ids`, and the platform's `tools`. */
  const holding = (ids: readonly string[], tools: readonly string[] = []) => ({
    tools: new Map<string, "*" | Set<string>>([
      ...ids.map((id) => [id, "*"] as const),
      [PLATFORM_INTEGRATION_ID, new Set(tools)] as const,
    ]),
    apiAccess: new Map(),
  });

  /**
   * The headers of a message of `member`: `list` is its assistant's, which holds the platform's
   * `tools` and those of `held`.
   */
  async function message(
    list: readonly string[] = [],
    limit: { spaceIds?: string[]; permissions?: string[]; originSpaceId?: string } = {},
    tools = ["propose_settings", "invoke_operation"],
    held: readonly string[] = list,
  ) {
    const { packageId } = await assistantOf(member);
    const [row] = await db.select().from(packages).where(eq(packages.id, packageId));
    const manifest = row!.draftManifest as { dependencies?: { integrations?: object } };
    await db
      .update(packages)
      .set({
        draftManifest: {
          ...manifest,
          dependencies: {
            ...manifest.dependencies,
            integrations: {
              ...manifest.dependencies?.integrations,
              ...Object.fromEntries(list.map((id) => [id, "^1.0.0"])),
            },
          },
        },
      })
      .where(eq(packages.id, packageId));
    const chatSessionId = await seedConversation(member);
    const run = await seedMessage(member, packageId, chatSessionId, {
      platformCeiling: {
        permissions: limit.permissions ?? null,
        spaceIds: limit.spaceIds ?? null,
        chatSessionId,
      },
    });
    releases.push(holdRunTreeScope(run.id, holding(held, tools)));
    return messageHeaders(member, member.orgId, {
      permissions: everyPermission(),
      ...limit,
      run: { id: run.id, injectedSkills: { skills: {} } },
    });
  }

  /** The headers of a run of a saved agent `member` launched, on `list`; `held`: hosted here. */
  async function run(list: readonly string[] = [], held?: readonly string[]) {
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
    if (held) releases.push(holdRunTreeScope(id, holding(held)));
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
          expect(text, audience).not.toContain("callable from a run");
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

    it("refuses the call to an agent that makes it anyway", async () => {
      const result = await app.request(`/api/mcp/o/${member.orgId}`, {
        method: "POST",
        headers: { ...(await message()), "content-type": "application/json", Accept: MCP_ACCEPT },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_integration_tool", arguments: { tool: "x__y", arguments: {} } },
        }),
      });
      expect(((await result.json()) as { error?: { code: number } }).error?.code).toBe(-32602);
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
      const items = await search(await message(["@acme/listed"]));

      expect(find(items, "@acme/listed")).toMatchObject({
        display_name: "Listed",
        on_list: true,
        active: true,
        account: "connected",
        tools: ["api_call"],
      });
      expect(find(items, "@acme/listed")!.next_step).toContain("call its tools");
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
      expect(upstreamHits).toBe(0);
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
      const ids = ["on", "off", "reachable", "elsewhere", "unused", "hidden", "unlisted", "box"];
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
          // One it can name no tool of yet is refused with the step the search gives.
          if (item) {
            expect(refusal === null, label).toBe(item.tools.length > 0);
            if (refusal !== null) expect(refusal, label).toContain(item.next_step);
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

    it("leaves out another team space's in a conversation limited to one, not the person's own", async () => {
      const other = await seedSpace({ orgId: member.orgId, name: "Atelier", visibility: "closed" });
      await seedSpaceMember({ spaceId: other.id, userId: member.user.id, presetRole: "builder" });
      await seedIntegration(api("@acme/elsewhere", "Elsewhere"), other.id);
      await seedIntegration(api("@acme/here", "Here"), member.defaultSpaceId);
      await seedIntegration(api("@acme/mine", "Mine"), personal);
      const ids = async (headers: Record<string, string>) =>
        (await search(headers)).map(({ id }) => id).filter((id) => id.startsWith("@acme/"));

      expect((await ids(await message())).sort()).toEqual([
        "@acme/elsewhere",
        "@acme/here",
        "@acme/mine",
      ]);
      // On the assistant's list or not.
      const limited = await message(["@acme/elsewhere"], { spaceIds: [member.defaultSpaceId] });
      expect((await ids(limited)).sort()).toEqual(["@acme/here", "@acme/mine"]);
      const described = await call(limited, "describe", {
        kind: "integration_tool",
        id: "@acme/elsewhere",
      });
      expect(described.data.code).toBe("not_found");
    });

    it("lists nothing to a message whose ceiling withholds integrations", async () => {
      await seedIntegration(api("@acme/mine", "Mine"), personal);
      const permissions = everyPermission().filter((p) => p !== "integrations:read");
      expect(await search(await message([], { permissions }))).toEqual([]);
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

  describe("how one is added", () => {
    const step = async (headers: Record<string, string>, id: string) =>
      find(await search(headers), id)!.next_step;

    for (const [what, manifest] of [
      ["its tools are known", () => api("@acme/new", "New")],
      ["its tools depend on the account", () => remote("@acme/new", "New")],
    ] as const) {
      it(`has the assistant offer the account first, then propose it: ${what}`, async () => {
        await seedIntegration(manifest(), personal, false);
        const headers = await message();
        const first = await step(headers, "@acme/new");
        expect(first.indexOf("`initiateIntegrationConnect`")).toBeGreaterThan(0);
        expect(first.indexOf("`propose_settings`")).toBeGreaterThan(
          first.indexOf("`initiateIntegrationConnect`"),
        );
        // Off in the personal space, it is connected there all the same.
        const { data } = await call(headers, "invoke_operation", {
          operation_id: "importIntegrationConnection",
          path_params: { packageId: "@acme/new", authKey: "api" },
          body: { credentials: { token: "secret" } },
        });
        expect(data).toMatchObject({ status: 200, space: { id: personal } });
        const then = await step(headers, "@acme/new");
        expect(then).toContain("`propose_settings`");
        expect(then).not.toContain("initiateIntegrationConnect");
      });
    }

    it("names the space to connect in, whichever one the conversation was opened in", async () => {
      await seedIntegration(remote("@acme/docs", "Docs"), personal, false);
      const headers = await message([], { originSpaceId: member.defaultSpaceId });
      const [, operation_id, space_id] = (await step(headers, "@acme/docs")).match(
        /`(initiateIntegrationConnect)`, with `space_id: "([^"]+)"`/,
      )!;
      const path_params = { packageId: "@acme/docs", authKey: "api" };
      const offered = await call(headers, "invoke_operation", {
        operation_id,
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

    it("offers no connect card in a conversation limited to other spaces, then proposes there", async () => {
      await seedIntegration(remote("@acme/docs", "Docs"), personal, false);
      await seedIntegration(api("@acme/listed", "Listed"), member.defaultSpaceId);
      const limited = await message(["@acme/listed"], { spaceIds: [member.defaultSpaceId] });
      const items = await search(limited);
      const { data } = await call(limited, "describe", {
        kind: "integration_tool",
        id: "@acme/docs",
      });
      expect(find(items, "@acme/docs")!.next_step).toContain("`propose_settings`");
      expect(find(items, "@acme/listed")).toMatchObject({ on_list: true, account: "none" });
      for (const told of [
        find(items, "@acme/docs")!.next_step,
        find(items, "@acme/listed")!.next_step,
        String(data.next_step),
      ]) {
        expect(told).toContain("limited to other spaces");
        expect(told).toContain("the integration's page in their personal space");
        expect(told).not.toContain("initiateIntegrationConnect");
      }
      // The card would open in a space the integration is not of.
      const offered = await call(limited, "invoke_operation", {
        operation_id: "initiateIntegrationConnect",
        path_params: { packageId: "@acme/docs", authKey: "api" },
      });
      expect(offered.data).toMatchObject({ status: 404, space: { id: member.defaultSpaceId } });

      await connect("@acme/docs");
      expect(await step(limited, "@acme/docs")).toMatch(/^Propose adding it/);

      // A limit that holds the personal space leaves the card where it serves.
      const within = await message(["@acme/listed"], {
        spaceIds: [personal, member.defaultSpaceId],
      });
      expect(await step(within, "@acme/listed")).toContain("`initiateIntegrationConnect`");
    });

    it("names no tool the assistant does not hold: the person does that part", async () => {
      await seedIntegration(api("@acme/new", "New"), personal);
      await seedIntegration(api("@acme/ready", "Ready"), personal);
      await seedIntegration(api("@acme/listed", "Listed"), personal);
      await connect("@acme/ready");
      const told = async (tools: string[]) => {
        const items = await search(await message(["@acme/listed"], {}, tools));
        return ["new", "ready", "listed"].map((name) => find(items, `@acme/${name}`)!.next_step);
      };
      const page = "on their **My assistant** page";

      const [toAdd, connected, onList] = await told(["invoke_operation"]);
      expect(toAdd).toMatch(/`initiateIntegrationConnect`.*, then tell the person to add it/);
      expect(toAdd).toContain(page);
      expect(connected).toStartWith(`Tell the person to add it ${page}`);
      expect(onList).toContain("`initiateIntegrationConnect`");

      const [proposed, then, listed] = await told(["propose_settings"]);
      expect(proposed).toMatch(/the integration's page in their personal space, then propose/);
      expect(then).toStartWith("Propose adding it");
      expect(listed).toContain(`tell the person to connect one ${page}`);

      const without = await told([]);
      expect(without[0]).toContain(`tell the person to add it ${page} and connect one there`);
      expect([toAdd, connected, ...without].join()).not.toContain("propose_settings");
      expect([proposed, listed, ...without].join()).not.toContain("initiateIntegrationConnect");
    });

    it("has it tell the person when every known tool waits for an approval", async () => {
      await seedIntegration(
        remoteIntegrationManifest({
          name: "@acme/closed",
          url: `http://127.0.0.1:${upstream.port}/mcp`,
        }),
        personal,
      );
      await snapshotTools({ orgId: member.orgId, packageId: "@acme/closed" }, [tool("wipe")]);
      const closed = find(await search(await message()), "@acme/closed")!;
      expect(closed).toMatchObject({ account: "not_needed", tools: [], pending_approval: 1 });
      expect(closed.next_step).toContain("approval");
      expect(closed.next_step).not.toContain("propose_settings");
    });

    it("sends the person to the page for a local server that declares no tool", async () => {
      await seedIntegration(
        { ...localIntegrationManifest({ name: "@acme/box", auths }), tools_policy: undefined },
        personal,
      );
      const box = find(await search(await message()), "@acme/box")!;
      expect(box.tools).toEqual([]);
      expect(box.next_step).toContain("the page of their assistant");
      expect(box.next_step).not.toContain("propose_settings");
    });

    describe("on the list with no tool known to be usable, as the refusal of its proposal says", () => {
      const box = () =>
        ({
          ...localIntegrationManifest({ name: "@acme/box", auths }),
          allow_undeclared_tools: true,
        }) as IntegrationManifest;
      /** The next step of `id`, on the list of a message holding none of it, and that refusal. */
      async function told(id: string, change: Record<string, unknown> = {}) {
        const next = await step(await message([id], {}, undefined, []), id);
        const refused = (await refusalOf({ id, ...change }))!;
        expect(refused).toStartWith(`No tool of '${id}' can be used yet. `);
        for (const text of [next, refused]) {
          expect(text).not.toMatch(/propose|adds? it|adding it/);
        }
        return { next, refused };
      }

      it("a local one that declares none, switched off", async () => {
        await seedIntegration(box(), personal, false);
        await connect("@acme/box");
        const { next, refused } = await told("@acme/box");
        const act = "ell the person to switch it on, on the integration's page";
        expect(next).toContain(`switched off in the personal space: t${act}`);
        expect(refused).toContain(`T${act}`);
      });

      it("the same, on, with two accounts", async () => {
        await seedIntegration(box(), personal);
        await connect("@acme/box", "sales@acme.test");
        const connection_id = await connect("@acme/box", "support@acme.test");
        const { refused } = await told("@acme/box", { connection_id });
        expect(refused).toContain("Tell the person to choose the account to use on their");
      });

      it("the same, nothing else being missing", async () => {
        await seedIntegration(box(), personal);
        await connect("@acme/box");
        const { refused } = await told("@acme/box", { tools: ["run"] });
        expect(refused).toContain("Tell the person to choose its tools on their **My assistant**");
      });

      for (const enabled of [false, true]) {
        it(`a remote one whose tools wait for an approval, ${enabled ? "on" : "off"}`, async () => {
          await seedIntegration(
            remoteIntegrationManifest({
              name: "@acme/closed",
              url: `http://127.0.0.1:${upstream.port}/mcp`,
              auths,
            }),
            personal,
            enabled,
          );
          const connectionId = await connect("@acme/closed");
          await snapshotTools({ orgId: member.orgId, packageId: "@acme/closed" }, [tool("wipe")], {
            connectionId,
          });
          const { next, refused } = await told("@acme/closed");
          for (const text of [next, refused]) {
            expect(text).toContain("ell the person that every tool its server lists waits");
          }
        });
      }

      it("but a remote one never listed is still proposed, once an account serves it", async () => {
        await seedIntegration(remote("@acme/docs", "Docs"), personal, false);
        expect(await step(await message(["@acme/docs"]), "@acme/docs")).toMatch(
          /offer to connect one.*, then propose it with/,
        );
        expect(await refusalOf({ id: "@acme/docs", tools: ["find"] })).toMatch(
          /yet\. Offer to connect one.*, then propose it with/,
        );
        await seedIntegration(remote("@acme/on", "On"), personal);
        await message(["@acme/on"]);
        expect(await refusalOf({ id: "@acme/on", tools: ["find"] })).toMatch(
          /yet\. Offer to connect one.*, then propose this change again\.$/,
        );
      });
    });

    it("promises no card to a person whose role in their own space refuses it", async () => {
      await seedIntegration(api("@acme/new", "New"), personal);
      await seedIntegration(api("@acme/listed", "Listed"), personal, false);
      await connect("@acme/new");
      await db
        .update(organizations)
        .set({ personalSpacePresetRole: "viewer" })
        .where(eq(organizations.id, member.orgId));
      const items = await search(await message(["@acme/listed"], {}, undefined, []));
      for (const id of ["@acme/new", "@acme/listed"]) {
        expect(find(items, id)!.next_step).toContain("no `agents:run` in their personal space");
        expect(find(items, id)!.next_step).not.toMatch(/propose|My assistant/);
        expect(await refusalOf({ id, tools: ["api_call"] })).toContain("agents:run");
      }
      expect(items).toHaveLength(2);
      // Another agent's run proposes nothing: its person's right to is not its concern.
      expect((await search(await run()))[0]!.next_step).toContain("Say in your answer");
    });

    it("still proposes under a credential that carries less than the person holds", async () => {
      await seedIntegration(api("@acme/new", "New"), personal);
      await connect("@acme/new");
      const permissions = everyPermission().filter((p) => p !== "agents:run");
      expect(await step(await message([], { permissions }), "@acme/new")).toStartWith("Propose");
      expect(await refusalOf({ id: "@acme/new", tools: ["api_call"], access: "read" })).toBeNull();
    });

    it("sends the assistant to its tools of an integration of the list only when it holds them", async () => {
      for (const [name, on] of [
        ["held", true],
        ["off", false],
        ["missing", true],
      ] as const) {
        await seedIntegration(api(`@acme/${name}`, name), personal, on);
        await connect(`@acme/${name}`);
      }
      const ids = ["@acme/held", "@acme/off", "@acme/missing"];
      const told = async (tools: string[]) => {
        const items = await search(await message(ids, {}, tools, ["@acme/held"]));
        return ids.map((id) => find(items, id)!.next_step);
      };
      const [held, off, missing] = await told(["propose_settings", "invoke_operation"]);
      expect(held).toContain("call its tools");
      expect(off).toContain("switched off in the personal space: propose it with");
      expect(missing).toContain("you hold no tool of it in this message");
      expect([off, missing].join()).not.toContain("call its tools");
      const [, byThePerson] = await told(["invoke_operation"]);
      expect(byThePerson).toContain("tell the person to switch it on");
      expect(byThePerson).not.toContain("propose_settings");
    });

    it("says both when one of the list is off and has no account", async () => {
      await seedIntegration(api("@acme/listed", "Listed"), personal, false);
      expect(
        await step(await message(["@acme/listed"], {}, undefined, []), "@acme/listed"),
      ).toMatch(
        /switched off.*no account to serve it: offer to connect one.*, then propose it with/,
      );
    });

    it("lists the accounts to choose from when there are several, to the assistant alone", async () => {
      await seedIntegration(api("@acme/crm", "CRM"), personal);
      await connect("@acme/crm", "sales@acme.test");
      expect(find(await search(await message()), "@acme/crm")).not.toHaveProperty("accounts");
      await connect("@acme/crm", "support@acme.test");
      const rows = await db.select().from(integrationConnections);
      const headers = await message();
      const { data } = await call(headers, "describe", {
        kind: "integration_tool",
        id: "@acme/crm",
      });
      for (const crm of [find(await search(headers), "@acme/crm")!, data]) {
        const { accounts, next_step } = crm as { accounts: object[]; next_step: string };
        expect(accounts).toHaveLength(2);
        expect(accounts).toEqual(
          expect.arrayContaining(rows.map(({ id, label }) => ({ id, label }))),
        );
        expect(next_step).toContain("the `connection_id` of one of its `accounts`");
      }
      expect(find(await search(await run()), "@acme/crm")).not.toHaveProperty("accounts");
    });

    it("has an account that no longer signs in reconnected, rather than another connected", async () => {
      await seedIntegration(remote("@acme/docs", "Docs"), personal);
      const dead = await connect("@acme/docs", "sales@acme.test");
      await snapshotTools({ orgId: member.orgId, packageId: "@acme/docs" }, [tool("find_page")], {
        connectionId: dead,
      });
      await db.update(integrationConnections).set({ needsReconnection: true });
      const described = async (headers: Record<string, string>) =>
        (await call(headers, "describe", { kind: "integration_tool", id: "@acme/docs" })).data;
      const toAdd = await message();
      for (const docs of [find(await search(toAdd), "@acme/docs")!, await described(toAdd)]) {
        // Its tools were listed through an account that no longer answers for them.
        expect(docs).toMatchObject({ account: "needs_reconnection", tools: [] });
        expect(docs).not.toHaveProperty("accounts");
        expect(docs.next_step).toStartWith("Its account no longer signs in: offer to reconnect it");
      }
      expect(await step(toAdd, "@acme/docs")).toContain("then propose adding it");
      // What it says is what the call takes.
      const [, operation_id, space_id, connection_id] = (await step(toAdd, "@acme/docs")).match(
        /`(initiateIntegrationConnect)`, with `space_id: "([^"]+)"`.*`connection_id: "([^"]+)"`/,
      )!;
      expect(connection_id).toBe(dead);
      const offered = await call(toAdd, "invoke_operation", {
        operation_id,
        space_id,
        path_params: { packageId: "@acme/docs", authKey: "api" },
        body: { connection_id },
      });
      expect(offered.data).toMatchObject({ status: 200, space: { id: personal } });
      expect(JSON.stringify(await search(await run()))).not.toContain(dead);
      const byThePerson = await step(await message([], {}, []), "@acme/docs");
      expect(byThePerson).toContain("reconnect");
      expect(byThePerson).not.toContain("`");

      // A second account makes it a choice, the first one still in it.
      const live = await connect("@acme/docs", "support@acme.test");
      const both = find(await search(toAdd), "@acme/docs")!;
      expect(both.account).toBe("connected");
      expect(both.accounts).toHaveLength(2);
      expect(both.accounts).toEqual(
        expect.arrayContaining([
          { id: dead, label: "sales@acme.test", needs_reconnection: true },
          { id: live, label: "support@acme.test" },
        ]),
      );
      expect(both.next_step).toContain("the `connection_id` of one of its `accounts`");

      await db.update(integrationConnections).set({ needsReconnection: true });
      const none = find(await search(toAdd), "@acme/docs")!;
      expect(none.account).toBe("needs_reconnection");
      expect(none.accounts).toHaveLength(2);
      expect(none.next_step).toMatch(/reconnect the one to use.*one of its `accounts`/);

      // Of the list, and still held by the loop that found it dead.
      await db.delete(integrationConnections).where(eq(integrationConnections.id, live));
      const listed = await step(await message(["@acme/docs"]), "@acme/docs");
      expect(listed).toContain("with no account that still signs in: offer to reconnect it");
      expect(listed).toContain(dead);
    });

    it("has an account that nothing identifies replaced, never reconnected by its id", async () => {
      await seedIntegration(api("@acme/crm", "CRM"), personal);
      const dead = await connect("@acme/crm", PLACEHOLDER_ACCOUNT_ID);
      const expired = () => db.update(integrationConnections).set({ needsReconnection: true });
      await expired();
      const toAdd = await message();
      const alone = await step(toAdd, "@acme/crm");
      expect(alone).toMatch(
        /offer to connect another.*`initiateIntegrationConnect`.*propose adding/,
      );
      expect(alone).toContain("the `connection_id` of the new account");
      expect(alone).not.toContain(dead);

      // Beside one that can be reconnected, that one alone is named.
      const known = await connect("@acme/crm", "sales@acme.test");
      await expired();
      const mixed = await step(toAdd, "@acme/crm");
      expect(mixed).toContain("reconnect one that can be, or connect another");
      expect(mixed).toContain(`to reconnect, \`connection_id: "${known}"\``);
      expect(mixed).toContain("the `connection_id` of one of its `accounts`");
      expect(mixed).not.toContain(dead);

      // On the list, the new one is still to be chosen.
      await db.delete(integrationConnections).where(eq(integrationConnections.id, known));
      const proposes = await step(await message(["@acme/crm"]), "@acme/crm");
      expect(proposes).toMatch(
        /connect another.*, then propose it with `propose_settings` and the/,
      );
      expect(proposes).toContain("accepting chooses that account");
      const byThePerson = await step(await message([], {}, []), "@acme/crm");
      expect(byThePerson).toMatch(/connect another.*, then tell the person to choose the account/);
      expect(byThePerson).not.toContain("`");
    });

    it("tells another agent what it holds, whatever the personal space has", async () => {
      await seedIntegration(api("@acme/held", "Held"), personal, false);
      await seedIntegration(api("@acme/missing", "Missing"), personal);
      await connect("@acme/missing");
      const items = await search(await run(["@acme/held", "@acme/missing"], ["@acme/held"]));
      expect(find(items, "@acme/held")!.next_step).toContain("call its tools");
      expect(find(items, "@acme/missing")!.next_step).toContain(
        "If you hold none, say in your answer",
      );
    });

    it("has another agent say it in its answer, and names it no tool of the assistant's", async () => {
      await seedIntegration(api("@acme/crm", "CRM"), personal);
      await seedIntegration(remote("@acme/docs", "Docs"), personal);
      await seedIntegration(api("@acme/listed", "Listed"), personal);
      const items = await search(await run(["@acme/listed"]));
      for (const id of ["@acme/crm", "@acme/docs"]) {
        expect(find(items, id)).toMatchObject({ on_list: false });
        expect(find(items, id)!.next_step).toContain("Say in your answer");
      }
      expect(find(items, "@acme/listed")).toMatchObject({ on_list: true, account: "none" });
      expect(JSON.stringify(items)).not.toMatch(/propose_settings|initiateIntegrationConnect/);
    });
  });
});

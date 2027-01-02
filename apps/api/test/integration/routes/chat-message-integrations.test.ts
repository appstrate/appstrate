// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations of an assistant's list in a message of its conversation: prepared as a launch by
 * hand prepares them, in the person's own space. The platform is the real one; the model provider is
 * scripted, the MCP servers and the sandbox are fakes.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import {
  connectionCalls,
  integrationConnections,
  integrationToolBlocks,
  integrationToolSnapshots,
  notifications,
  organizations,
  runs,
} from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { CALL_JOURNAL_FLUSH_TIMEOUT_MS } from "@appstrate/core/sidecar-types";
import { RUN_CONNECT_OFFERS_HEADER } from "@appstrate/core/start-run-client";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { drainAudits } from "../../../src/services/audit.ts";
import { launchMessage } from "../../../src/services/chat-messages/launch.ts";
import { LEFT_OUT_HEADING } from "../../../src/services/chat-messages/left-out.ts";
import { runMessageLoop } from "../../../src/services/chat-messages/loop.ts";
import { FIRST_TOOLS_WAIT_MS } from "../../../src/services/chat-messages/open-tools.ts";
import {
  sweepOwedConversations,
  wakeConversation,
} from "../../../src/services/chat-messages/wake.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";
import { listHostedRuns } from "../../../src/services/run-tracker.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { deactivatePackage } from "../../../src/services/space-packages.ts";
import { assistantOf, giveIntegration } from "../../helpers/assistant.ts";
import { authHeaders, memberContext, type TestContext } from "../../helpers/auth.ts";
import {
  chatOf,
  noticesOf,
  platformTextOf,
  seedChat,
  systemTextOf,
  textOf,
  toolNames,
  useChatScript,
  type ModelRequest,
} from "../../helpers/chat.ts";
import {
  bearerApiKeyAuth,
  bearerOauthAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { db } from "../../helpers/db.ts";
import { withEnv } from "../../helpers/env.ts";
import {
  startFakeMcpServer,
  type FakeMcpServer,
  type FakeMcpServerOptions,
} from "../../helpers/fake-mcp-server.ts";
import {
  useFakeSandboxBackend,
  type FakeSandbox,
  type FakeSandboxOptions,
} from "../../helpers/fake-sandbox.ts";
import {
  apiIntegrationManifest,
  localIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { seedLaunchedRun } from "../../helpers/message-fixtures.ts";
import { getTestApp } from "../../helpers/app.ts";
import { waitForRunPipelineSettled, waitUntil } from "../../helpers/run-connection-fixtures.ts";
import {
  GMAIL_PACKAGE_ID,
  seedPinnedClient,
  seedRefreshConnection,
} from "../../helpers/refresh-fixtures.ts";
import { seedPublishedVersion, seedSchedule, seedSpacePackage } from "../../helpers/seed.ts";
import { insertToolApprovals } from "../../helpers/tool-policy.ts";
import { hang, PDF, runEnded } from "../../helpers/scripted-model.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import { defaultModel } from "../../../src/services/org-models.ts";

const TOKEN = "tok-of-the-person";
const DOCS = "@acme/docs";
const SHELL = "@acme/shell";
const FILES = "@acme/files";

describe("the integrations of an assistant's list in a message", () => {
  let ctx: TestContext;
  /** The same person, in their own space: where their integrations are switched on and connected. */
  let home: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  let modelId: string;
  let restoreEgress: () => void;
  let servers: FakeMcpServer[] = [];
  let sandbox: FakeSandbox | undefined;
  const script = useChatScript();

  beforeAll(() => {
    restoreEgress = allowLoopbackOAuthEgress();
  });
  afterAll(() => restoreEgress());

  beforeEach(async () => {
    ({ ctx, chat, id, modelId } = await seedChat());
    await defaultModel.setDefault(ctx.orgId, modelId);
    const { scope } = await assistantOf(ctx);
    home = { ...ctx, defaultSpaceId: scope.spaceId };
  });
  afterEach(() => {
    for (const server of servers) server.stop();
    servers = [];
    sandbox?.close();
    sandbox = undefined;
  });

  const serve = (options: FakeMcpServerOptions = {}) => {
    const server = startFakeMcpServer({ tools: ["search"], bearer: TOKEN, ...options });
    servers.push(server);
    return server;
  };
  const connected = (integrationId: string, account?: string) =>
    seedProxyConnection(home, integrationId, "primary", { token: TOKEN }, account);

  /** A remote integration on the list, its server at `url`. */
  async function giveRemote(
    url: string,
    given: Parameters<typeof giveIntegration>[2] = {},
    { oauth, name = DOCS }: { oauth?: Record<string, unknown>; name?: string } = {},
  ) {
    const manifest = remoteIntegrationManifest({
      name,
      url,
      auths: { primary: bearerApiKeyAuth([`${new URL(url).origin}/**`]) },
      allowUndeclaredTools: true,
    });
    await seedProxyIntegration(home, {
      ...manifest,
      ...(oauth ? { auths: { primary: oauth } } : {}),
    } as IntegrationManifest);
    await giveIntegration(ctx, name, { tools: "*", ...given });
  }

  /** A local integration on the list, needing no account; `open`: to tools it does not declare. */
  async function giveLocal(
    name = SHELL,
    given: Parameters<typeof giveIntegration>[2] = {},
    open = true,
  ) {
    const { auths: _none, ...manifest } = localIntegrationManifest({
      name,
      auths: {},
      ...(open ? { allow_undeclared_tools: true } : {}),
    });
    await seedProxyIntegration(home, manifest as IntegrationManifest);
    await giveIntegration(ctx, name, { tools: "*", ...given });
  }

  const useSandbox = (options: FakeSandboxOptions = {}) =>
    (sandbox = useFakeSandboxBackend({
      tools: { [SHELL]: [{ name: "exec" }], [FILES]: [{ name: "list" }] },
      ...options,
    }));

  /** A message's run ends before its teardown does. */
  const closed = (fake: FakeSandbox) =>
    waitUntil("the sandbox closed", async () => fake.stops.length > 0 && !fake.running());

  /** What the platform said of the integrations missing, before the person's words. */
  const missingOf = (request: ModelRequest) => {
    const text = platformTextOf(request);
    const from = text.indexOf(LEFT_OUT_HEADING);
    return from < 0 ? "" : text.slice(from);
  };
  const warningsOf = (entries: readonly PublicTranscriptEntry[]) =>
    entries.filter((entry) => entry.kind === "step" && entry.type === "warning");
  const endOf = (entries: readonly PublicTranscriptEntry[]) => {
    const last = entries.at(-1)!;
    return last.kind === "step" ? last.data : {};
  };
  const ref = () => ({ orgId: ctx.orgId, sessionId: id });
  /** A message the platform opens on a run that ended, its unknown tools waited for `waitMs`. */
  async function wakeWaiting(waitMs: number) {
    await seedLaunchedRun(ctx, id, { status: "success" });
    const refusal = await wakeConversation(ref(), (request) =>
      launchMessage({
        ...request,
        runLoop: (input) =>
          runMessageLoop({
            ...input,
            tools: { ...input.tools, firstToolsWaitMs: waitMs },
          }),
      }),
    );
    expect(refusal).toBeUndefined();
    return chat.ended(id);
  }

  describe("one that serves", () => {
    it("is offered as a run's is, called with the person's account, recorded and journaled", async () => {
      const server = serve();
      await giveRemote(server.url);
      const connectionId = await connected(DOCS);
      const { requests } = script(({ messages }) =>
        messages.at(-1)!.role === "tool"
          ? "Trouvé."
          : { name: "acme_docs__search", arguments: { query: "bilan" } },
      );
      const run = await chat.say(id, "cherche");
      expect(run.status).toBe("success");
      expect(toolNames(requests[0]!)).toContain("acme_docs__search");
      expect(missingOf(requests[0]!)).toBe("");
      expect(textOf(requests[1]!.messages.at(-1))).toContain("bilan");
      expect(new Set(server.authorizations)).toEqual(new Set([`Bearer ${TOKEN}`]));

      expect(run.resolvedConnections).toMatchObject({ [DOCS]: [{ connectionId }] });
      expect(run.resolvedIntegrationVersions).toMatchObject({ [DOCS]: { version: "1.0.0" } });
      const ofTheCall = () =>
        db.select().from(connectionCalls).where(eq(connectionCalls.toolName, "search"));
      await waitUntil("the call journaled", async () => (await ofTheCall()).length > 0);
      expect(await ofTheCall()).toEqual([
        expect.objectContaining({
          connectionId,
          integrationId: DOCS,
          spaceId: home.defaultSpaceId,
          runId: run.id,
          chatSessionId: id,
          outcome: "200",
        }),
      ]);
      const entries = await chat.transcript(id);
      expect(warningsOf(entries)).toEqual([]);
      // Known as the call is made: it reads under its integration while it runs.
      expect(
        entries.flatMap((entry) =>
          entry.kind === "message" && entry.role === "assistant"
            ? entry.parts.filter((part) => part.type === "tool_call")
            : [],
        ),
      ).toMatchObject([
        {
          name: "acme_docs__search",
          presentation: {
            call: "remote_tool",
            title: "search",
            subject: { kind: "integration", id: DOCS },
          },
        },
      ]);
    });

    it("is absent of a list it was never put on", async () => {
      const server = serve();
      await seedProxyIntegration(home, remoteIntegrationManifest({ name: DOCS, url: server.url }));
      const { requests } = script(() => "Vu.");
      const run = await chat.say(id, "cherche");
      expect(toolNames(requests[0]!).filter((name) => name.startsWith("acme_"))).toEqual([]);
      expect(run.resolvedConnections).toBeNull();
      expect(server.methods).toEqual([]);
    });

    it("hands a PDF its api_call reads to the model as a file", async () => {
      const crm = "@acme/crm";
      await seedProxyIntegration(
        home,
        apiIntegrationManifest({
          name: crm,
          apiCall: { authKey: "primary" },
          auths: { primary: bearerApiKeyAuth(["https://1.1.1.1/**"]) },
        }),
      );
      await giveIntegration(ctx, crm, { tools: ["api_call"] });
      await connected(crm);
      const { requests } = script(({ messages }) =>
        messages.some(({ role }) => role === "tool")
          ? "Lu."
          : {
              name: "acme_crm__api_call",
              arguments: { method: "GET", target: "https://1.1.1.1/f.pdf", read_as_file: true },
            },
      );
      const scripted = globalThis.fetch;
      globalThis.fetch = Object.assign(
        ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
          String(input instanceof Request ? input.url : input).startsWith("https://1.1.1.1/")
            ? Promise.resolve(new Response(PDF, { headers: { "content-type": "application/pdf" } }))
            : scripted(input, init)) as typeof fetch,
        { preconnect: scripted.preconnect },
      );
      try {
        expect((await chat.say(id, "lis le PDF")).status).toBe("success");
      } finally {
        globalThis.fetch = scripted;
      }
      expect(JSON.stringify(requests[1]!.messages)).toContain(PDF.toString("base64"));
    });
  });

  describe("one that cannot be had leaves the message to answer, and is told why", () => {
    /** Says two messages: the first is told `expected` of `integration`, the second nothing again. */
    async function expectTold(integration: string, ...expected: string[]) {
      const { requests } = script(() => "Vu.");
      expect((await chat.say(id, "un")).status).toBe("success");
      const told = missingOf(requests[0]!);
      expect(told).toContain(`\`${integration}\``);
      for (const text of expected) expect(told).toContain(text);
      expect(toolNames(requests[0]!).some((name) => /^acme_/.test(name))).toBe(false);
      await chat.say(id, "deux");
      expect(missingOf(requests[1]!)).toBe("");
      expect(warningsOf(await chat.transcript(id))).toEqual([]);
      return requests;
    }

    it("no account", async () => {
      await giveRemote(serve().url);
      await expectTold(DOCS, "no account of the user's is connected", "`primary`");
      // Once it is connected, the section says that nothing is missing any more.
      await connected(DOCS);
      const { requests } = script(() => "Vu.");
      await chat.say(id, "trois");
      expect(toolNames(requests[0]!)).toContain("acme_docs__search");
      expect(missingOf(requests[0]!)).not.toContain(DOCS);
      expect(platformTextOf(requests[0]!)).not.toBe("");
    });

    it("an account that no longer signs in", async () => {
      await giveRemote(serve().url);
      const connectionId = await connected(DOCS);
      await db
        .update(integrationConnections)
        .set({ needsReconnection: true })
        .where(eq(integrationConnections.id, connectionId));
      await expectTold(DOCS, "its account no longer signs in");
    });

    it("several accounts, none chosen", async () => {
      await giveRemote(serve().url);
      await connected(DOCS, "one");
      await connected(DOCS, "two");
      await expectTold(DOCS, "several accounts could serve it and none is chosen");
    });

    it("switched off in the person's own space", async () => {
      await giveRemote(serve().url);
      await connected(DOCS);
      await deactivatePackage({ orgId: ctx.orgId, spaceId: home.defaultSpaceId }, DOCS);
      await expectTold(DOCS, "switched off in the user's personal space");
    });

    it("no sandbox on this instance", async () => {
      _setSandboxBackendForTesting(null);
      try {
        await giveLocal();
        await expectTold(SHELL, "this Appstrate instance has none");
      } finally {
        _setSandboxBackendForTesting(undefined);
      }
    });

    it("no agent the person may run in their own space: none is held, said once", async () => {
      await db
        .update(organizations)
        .set({ personalSpacePresetRole: "viewer" })
        .where(eq(organizations.id, ctx.orgId));
      const server = serve();
      const member = await memberContext(ctx, "member");
      const { scope } = await assistantOf(member);
      [ctx, chat, id] = [member, chatOf(member), chatOf(member).newId()];
      home = { ...member, defaultSpaceId: scope.spaceId };
      await giveRemote(server.url, { required: true });
      await connected(DOCS);
      const { requests } = script(() => "Vu.");
      expect((await chat.say(id, "un")).status).toBe("success");
      expect(missingOf(requests[0]!)).toContain("`agents:run`");
      expect(systemTextOf(requests[0]!)).not.toContain("not on your list");
      expect(toolNames(requests[0]!).some((name) => name.startsWith("acme_"))).toBe(false);
      await chat.say(id, "deux");
      expect(missingOf(requests[1]!)).toBe("");
      expect(server.methods).toEqual([]);
    });
  });

  describe("one whose tools are all blocked is told with who lifts the block, and recorded", () => {
    const API = "@acme/api";
    const block = (packageId: string, toolName: string) =>
      db
        .insert(integrationToolBlocks)
        .values({ orgId: ctx.orgId, packageId, toolName, spaceId: null });

    for (const required of [false, true]) {
      it(`its server's tool${required ? ", required: it degrades the message as it does a run" : ""}`, async () => {
        const server = serve();
        await giveRemote(server.url, { tools: ["search"], required });
        await connected(DOCS);
        await block(DOCS, "search");
        const { requests } = script(() => "Vu.");
        const run = await chat.say(id, "un");
        expect(run.status).toBe("success");
        expect(missingOf(requests[0]!)).toContain(
          `\`${DOCS}\`: the tools you were given of it are blocked`,
        );
        expect(server.methods).toEqual([]);
        expect(run.metadata).toMatchObject({
          unavailable_tools: [{ integration_id: DOCS, name: "search", reason: "blocked_in_space" }],
        });
      });
    }

    it("its api_call", async () => {
      await seedProxyIntegration(
        home,
        apiIntegrationManifest({
          name: API,
          auths: { primary: bearerApiKeyAuth(["https://api.example.com/**"]) },
          apiCall: { authKey: "primary" },
        }),
      );
      await connected(API);
      await giveIntegration(ctx, API, { tools: ["api_call"] });
      await block(API, "api_call");
      const { requests } = script(() => "Vu.");
      const run = await chat.say(id, "un");
      expect(missingOf(requests[0]!)).toContain(
        `\`${API}\`: the tools you were given of it are blocked`,
      );
      expect(run.metadata).toMatchObject({
        unavailable_tools: [{ integration_id: API, name: "api_call", reason: "blocked_in_space" }],
      });
    });

    it("but not one that keeps another", async () => {
      await giveRemote(serve({ tools: ["search", "write"] }).url, { tools: ["search", "write"] });
      await connected(DOCS);
      await block(DOCS, "search");
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un");
      expect(toolNames(requests[0]!)).toContain("acme_docs__write");
      expect(missingOf(requests[0]!)).not.toContain(DOCS);
    });
  });

  describe("one the assistant requires", () => {
    /** Refused with `code`, naming the integration, and nothing kept. */
    async function expectRefused(code: string, integration: string, headers = {}, status = 409) {
      const { requests } = script(() => "Vu.");
      const response = await chatOf(ctx, headers).send(id, "un");
      const body = (await response.json()) as {
        code: string;
        errors: { field: string; code: string; connect_url?: string }[];
      };
      expect({ status: response.status, code: body.code }).toEqual({ status, code });
      expect(body.errors).toHaveLength(1);
      expect(body.errors[0]!.field).toBe(`integrations.${integration}`);
      expect(requests).toEqual([]);
      expect(await db.select().from(runs)).toEqual([]);
      return body.errors[0]!;
    }

    it("refuses the send with no account, with the link that connects one for who shows it", async () => {
      const { url } = serve();
      await giveRemote(
        url,
        { required: true },
        { oauth: bearerOauthAuth([`${new URL(url).origin}/**`]) },
      );
      const bare = await expectRefused("missing_integration_connection", DOCS);
      expect(bare.connect_url).toBeUndefined();
      const offered = await expectRefused("missing_integration_connection", DOCS, {
        [RUN_CONNECT_OFFERS_HEADER]: "1",
      });
      expect(offered.connect_url).toContain("http");
    });

    it("refuses the send without a sandbox", async () => {
      _setSandboxBackendForTesting(null);
      try {
        await giveLocal(SHELL, { required: true });
        await expectRefused("sandbox_backend_missing", SHELL);
      } finally {
        _setSandboxBackendForTesting(undefined);
      }
    });

    it("refuses the send when its server's address may not be opened", async () => {
      await giveRemote("http://169.254.169.254/mcp", { required: true });
      await connected(DOCS);
      await expectRefused("dependency_unresolved", DOCS, {}, 422);
    });

    it("refuses the send when none of its tools is selected", async () => {
      useSandbox();
      await giveLocal(SHELL, { required: true, tools: [] });
      await expectRefused("dependency_unresolved", SHELL, {}, 422);
    });

    it("refuses the send when its account can no longer be delivered", async () => {
      await giveRemote(serve().url, { required: true });
      const connectionId = await connected(DOCS);
      await db
        .update(integrationConnections)
        .set({ credentialsEncrypted: "unreadable" })
        .where(eq(integrationConnections.id, connectionId));
      await expectRefused("dependency_unresolved", DOCS, {}, 422);
    });

    it("refuses the send when its account is found dead on the way, and the next with the link that reconnects it", async () => {
      const provider = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
      });
      try {
        useSandbox();
        const clientId = await seedPinnedClient(home, provider.url.href, {
          env: { TOKEN: { value: "{$credential.access_token}" } },
        });
        await seedPublishedVersion(GMAIL_PACKAGE_ID, "1.0.0");
        await seedSpacePackage(home.defaultSpaceId, GMAIL_PACKAGE_ID);
        await seedRefreshConnection(home, clientId, { expiresAt: new Date(Date.now() + 60_000) });
        await giveIntegration(ctx, GMAIL_PACKAGE_ID, { tools: ["send"], required: true });
        await expectRefused("dependency_unresolved", GMAIL_PACKAGE_ID, {}, 422);
        const error = await expectRefused("missing_integration_connection", GMAIL_PACKAGE_ID, {
          [RUN_CONNECT_OFFERS_HEADER]: "1",
        });
        expect(error.code).toBe("needs_reconnection");
        expect(error.connect_url).toContain("http");
      } finally {
        await provider.stop(true);
      }
    });

    it("tells the ended runs, with its name, when the platform opened the message", async () => {
      script(() => "Vu.");
      await chat.say(id, "un");
      const launched = await seedLaunchedRun(ctx, id, { status: "success" });
      await giveRemote(serve().url, { required: true });
      const { requests } = script(() => "Vu.");
      await wakeConversation(ref());
      expect(requests).toEqual([]);
      expect(noticesOf(await chat.transcript(id))).toMatchObject([
        { runId: launched.id, reason: "integration_unavailable", integration: DOCS },
      ]);
      // Told for good.
      await sweepOwedConversations(new Date(Date.now() + 1_000));
      expect(noticesOf(await chat.transcript(id))).toHaveLength(1);
    });

    it("ends the message in an error naming it when it fails to open", async () => {
      await giveRemote(serve({ bearer: "another" }).url, { required: true });
      await connected(DOCS);
      const { requests } = script(() => "Vu.");
      const run = await chat.say(id, "un");
      expect(run.status).toBe("failed");
      expect(run.error).toContain(DOCS);
      expect(requests).toEqual([]);
      expect(endOf(await chat.transcript(id))).toMatchObject({ error_integration: DOCS });
    });

    it("ends the message in an error naming it when it fails once the model answers", async () => {
      const failing = Promise.withResolvers<void>();
      const starting = Promise.withResolvers<void>();
      const server = serve({
        bearer: "another",
        hold: { method: "initialize", arrived: starting.resolve, until: failing.promise },
      });
      script(() => "Vu.");
      await chat.say(id, "un");
      await giveRemote(server.url, { required: true });
      await connected(DOCS);
      script(async (_request, signal) => {
        failing.resolve();
        await hang(signal);
        return "";
      });
      const run = await wakeWaiting(50);
      expect(run.status).toBe("failed");
      expect(run.error).toContain(DOCS);
      expect(endOf(await chat.transcript(id))).toMatchObject({ error_integration: DOCS });
    });
  });

  describe("one that this instance itself serves", () => {
    const REMOTE = "@acme/own";
    const API = "@acme/own-api";
    const APP_URL = process.env.APP_URL ?? "http://localhost:3000";

    /** One by its MCP server, one by the addresses its `api_call` may reach, beside another's. */
    beforeEach(async () => {
      await giveRemote(serve().url);
      await connected(DOCS);
      await seedProxyIntegration(
        home,
        remoteIntegrationManifest({
          name: REMOTE,
          url: `${APP_URL}/api/mcp/o/${ctx.orgId}`,
          allowUndeclaredTools: true,
        }),
      );
      await giveIntegration(ctx, REMOTE, { tools: "*" });
      await seedProxyIntegration(
        home,
        apiIntegrationManifest({
          name: API,
          auths: {
            primary: bearerApiKeyAuth(["https://api.example.com/**", `${APP_URL}/api/**`]),
          },
          apiCall: { authKey: "primary" },
        }),
      );
      await connected(API);
      await giveIntegration(ctx, API, { tools: ["api_call"] });
    });

    it("is left out of a conversation limited to a space, which keeps the others", async () => {
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un", { spaceId: ctx.defaultSpaceId, restricted: true });
      const names = toolNames(requests[0]!);
      expect(names).toContain("acme_docs__search");
      expect(names).not.toContain("acme_own_api__api_call");
      for (const own of [REMOTE, API]) {
        expect(missingOf(requests[0]!)).toContain(`\`${own}\`: this Appstrate instance itself`);
      }
      expect(missingOf(requests[0]!)).not.toContain(DOCS);
      expect(warningsOf(await chat.transcript(id))).toEqual([]);
    });

    /** An `api_call` to `uri` on the list, in a message limited to a space, this instance at `app.acme.test`. */
    const sentWith = async (uri: string, fields: Record<string, string> = {}) =>
      withEnv({ APP_URL: "https://app.acme.test" }, async () => {
        const wide = "@acme/wide-api";
        const required = ["token", ...Object.keys(fields)];
        await seedProxyIntegration(
          home,
          apiIntegrationManifest({
            name: wide,
            auths: {
              primary: {
                ...bearerApiKeyAuth([uri]),
                credentialFields: required,
                requiredCredentialFields: required,
              },
            },
            apiCall: { authKey: "primary" },
          }),
        );
        await seedProxyConnection(home, wide, "primary", { token: TOKEN, ...fields });
        await giveIntegration(ctx, wide, { tools: ["api_call"] });
        const { requests } = script(() => "Vu.");
        await chat.say(id, "un", { spaceId: ctx.defaultSpaceId, restricted: true });
        const names = toolNames(requests[0]!);
        // Served elsewhere, now that this instance is at another address.
        expect(names).toContain("acme_own_api__api_call");
        const held = names.includes("acme_wide_api__api_call");
        expect(
          missingOf(requests[0]!).includes(`\`${wide}\`: this Appstrate instance itself`),
        ).toBe(!held);
        return held;
      });

    it("is so by a wildcard that covers this instance", async () => {
      expect(await sentWith("https://*.acme.test/**")).toBe(false);
    });

    it.each([
      ["app.acme.test", false],
      ["api.example.com", true],
    ])("is judged by the host its account completes: %s", async (host, held) => {
      expect(await sentWith("https://{$credential.host}/**", { host })).toBe(held);
    });

    it("is held by one without limit", async () => {
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un");
      expect(toolNames(requests[0]!)).toContain("acme_own_api__api_call");
      expect(missingOf(requests[0]!)).not.toContain("this Appstrate instance itself");
    });
  });

  it("a role preview holds none, says so once and advises to add none", async () => {
    const server = serve();
    await giveRemote(server.url, { required: true });
    const { requests } = script(() => "Vu.");
    const persona = `org_role=member; space=${ctx.defaultSpaceId}; role=preset:builder`;
    const run = await chatOf(ctx, { [VIEW_AS_HEADER]: persona }).say(id, "un");
    expect(run.status).toBe("success");
    expect(toolNames(requests[0]!)).not.toContain("acme_docs__search");
    expect(JSON.stringify(requests[0])).not.toContain(DOCS);
    expect(missingOf(requests[0]!)).toContain("This message previews a role");
    expect(systemTextOf(requests[0]!)).not.toContain("not on your list");
    expect(server.methods).toEqual([]);
  });

  it("gives the assistant the same tools by a message, by hand and by a schedule", async () => {
    useSandbox();
    await giveRemote(serve({ tools: ["search", "write"] }).url);
    await connected(DOCS);
    await giveLocal();
    const { packageId } = await assistantOf(ctx);
    const message = { text: "Va." };
    const sentBy = async (launch: () => Promise<unknown>) => {
      const { requests } = script(() => "Vu.");
      await launch();
      await waitForRunPipelineSettled();
      return toolNames(requests[0]!)
        .filter((name) => name.startsWith("acme_"))
        .sort();
    };
    const byMessage = await sentBy(() => chat.say(id, "va"));
    expect(byMessage).toEqual(["acme_docs__search", "acme_docs__write", "acme_shell__exec"]);
    const byHand = await sentBy(async () => {
      const response = await getTestApp().request(`/api/agents/${packageId}/run`, {
        method: "POST",
        headers: { ...authHeaders(home), "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });
      expect(response.status, await response.clone().text()).toBe(201);
    });
    expect(byHand).toEqual(byMessage);
    const { id: scheduleId } = await seedSchedule({
      packageId,
      orgId: ctx.orgId,
      spaceId: home.defaultSpaceId,
      userId: ctx.user.id,
      message,
    });
    expect(await sentBy(() => triggerScheduledRun(scheduleId))).toEqual(byMessage);
  });

  it("answers whatever five servers do that never do: known tools at once, others after the wait", async () => {
    const never = Promise.withResolvers<void>();
    const hold = { method: "none", until: never.promise };
    const five = Array.from({ length: 5 }, (_, i) => `docs${i}`);
    for (const name of five) {
      await giveRemote(serve({ hold }).url, {}, { name: `@acme/${name}` });
      await connected(`@acme/${name}`);
    }
    const { requests } = script(() => "Vu.");
    const offered = () =>
      toolNames(requests.at(-1)!)
        .filter((name) => name.startsWith("acme_"))
        .sort();
    const all = five.map((name) => `acme_${name}__search`);
    try {
      await chat.say(id, "zéro");
      expect(offered()).toEqual(all);
      hold.method = "initialize";
      expect((await chat.say(id, "un")).status).toBe("success");
      expect(offered()).toEqual(all);
      await db.delete(integrationToolSnapshots);
      expect((await wakeWaiting(50)).status).toBe("success");
      expect(offered()).toEqual([]);
      expect(requests).toHaveLength(3);
      expect(FIRST_TOOLS_WAIT_MS).toBe(10_000);
    } finally {
      never.resolve();
    }
  });

  describe("one whose tools are not known yet", () => {
    beforeEach(async () => {
      script(() => "Vu.");
      await chat.say(id, "zéro");
    });

    it("remote: holds the first word for the bound, goes on starting, and is known to the next", async () => {
      const listed = Promise.withResolvers<void>();
      const server = serve({ hold: { method: "tools/list", until: listed.promise } });
      await giveRemote(server.url);
      await connected(DOCS);
      const { requests } = script(async () => {
        listed.resolve();
        // Its listing is recorded while the message goes on.
        await waitUntil("the listing", async () => (await db.$count(integrationToolSnapshots)) > 0);
        return "Vu.";
      });
      expect((await wakeWaiting(50)).status).toBe("success");
      expect(toolNames(requests[0]!)).not.toContain("acme_docs__search");
      expect(systemTextOf(requests[0]!)).toContain(`The integration \`${DOCS}\` is still starting`);
      await chat.say(id, "un");
      expect(toolNames(requests[1]!)).toContain("acme_docs__search");
      expect(systemTextOf(requests[1]!)).not.toContain("still starting");
      expect(warningsOf(await chat.transcript(id))).toEqual([]);
    });

    it("local: its sandbox's removal holds no other message, and its run until it is gone", async () => {
      const removed = Promise.withResolvers<void>();
      const fake = useSandbox({ onStop: () => removed.promise });
      await giveLocal();
      const { requests } = script(async () => {
        // Told by a message of its own, once this one is torn down.
        if (requests.length === 1) await seedLaunchedRun(ctx, id, { status: "success" });
        return "Vu.";
      });
      try {
        const first = await chat.say(id, "un");
        await waitUntil("the next message", async () => requests.length === 2);
        expect(fake.running()).toBe(true);
        expect(listHostedRuns()).toContain(first.id);
        removed.resolve();
        await waitUntil("the run let go", async () => !listHostedRuns().includes(first.id));
      } finally {
        removed.resolve();
      }
    });

    it("remote: is told as partly there while its api_call is held", async () => {
      const { url } = serve({ bearer: "another" });
      const manifest = {
        ...remoteIntegrationManifest({
          name: DOCS,
          url,
          auths: { primary: bearerApiKeyAuth([`${new URL(url).origin}/**`]) },
          allowUndeclaredTools: true,
        }),
      } as Record<string, unknown>;
      const { _meta: meta } = apiIntegrationManifest({
        name: DOCS,
        auths: {},
        apiCall: { authKey: "primary" },
      }) as { _meta?: Record<string, unknown> };
      manifest._meta = { ...(manifest._meta as object | undefined), ...meta };
      await seedProxyIntegration(home, manifest as IntegrationManifest);
      await giveIntegration(ctx, DOCS, { tools: "*" });
      await connected(DOCS);
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un");
      expect(toolNames(requests[0]!)).toContain("acme_docs__api_call");
      const told = systemTextOf(requests[0]!);
      expect(told).toContain(`The integration \`${DOCS}\` did not start`);
      expect(told).toContain("the tools its server serves are missing");
    });

    it("local: the same, its sandbox started at once", async () => {
      let ready = false;
      const fake = useSandbox({ state: () => ({ state: ready ? "ready" : "starting" }) });
      await giveLocal();
      const { requests } = script(async () => {
        ready = true;
        await waitUntil("the listing", async () => (await db.$count(integrationToolSnapshots)) > 0);
        return "Vu.";
      });
      expect((await wakeWaiting(50)).status).toBe("success");
      expect(fake.starts).toHaveLength(1);
      expect(toolNames(requests[0]!)).not.toContain("acme_shell__exec");
      expect(systemTextOf(requests[0]!)).toContain(
        `The integration \`${SHELL}\` is still starting`,
      );
      await closed(fake);
      await chat.say(id, "un");
      expect(toolNames(requests[1]!)).toContain("acme_shell__exec");
      // Its tools known, no sandbox for a message that calls none.
      expect(fake.starts).toHaveLength(1);
    });

    it("one that fails is told in this message, which answers", async () => {
      await giveRemote(serve({ bearer: "another" }).url);
      await connected(DOCS);
      const { requests } = script(() => "Vu.");
      expect((await chat.say(id, "un")).status).toBe("success");
      expect(systemTextOf(requests[0]!)).toContain(`The integration \`${DOCS}\` did not start`);
      expect(warningsOf(await chat.transcript(id))).toEqual([]);
    });
  });

  /** The tools of the local {@link SHELL} a request holds. */
  const held = (request: ModelRequest) =>
    toolNames(request).filter((name) => name.startsWith("acme_shell__"));

  /** The tools of an agent's run that selects `selection`, launched in the person's space. */
  async function ofRun(selection: "*" | string[]) {
    const { requests } = script(() => "Vu.");
    const response = await getTestApp().request("/api/runs/inline", {
      method: "POST",
      headers: { ...authHeaders(home), "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Va.",
        manifest: {
          name: "@inline/x",
          version: "0.0.0",
          type: "agent",
          schema_version: "0.2",
          dependencies: { integrations: { [SHELL]: "^1.0.0" } },
          integrations_configuration: { [SHELL]: { tools: selection } },
        },
      }),
    });
    expect(response.status).toBe(201);
    await waitForRunPipelineSettled();
    return held(requests[0]!);
  }

  describe("one that starts and gives no tool", () => {
    const told = (request: ModelRequest) =>
      systemTextOf(request)
        .split("\n")
        .find((line) => line.startsWith(`The integration \`${DOCS}\` gives you no tool`));

    it("is told as offering its tools no longer, at its first listing and from the stored one", async () => {
      await giveRemote(serve().url, { tools: ["gone"] });
      await connected(DOCS);
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un");
      await chat.say(id, "deux");
      for (const request of requests) {
        expect(told(request)).toContain("it no longer offers the tools you were given of it");
      }
      expect(requests).toHaveLength(2);
    });

    it("is told as waiting for the organization's approval", async () => {
      const { url } = serve();
      await seedProxyIntegration(
        home,
        remoteIntegrationManifest({
          name: DOCS,
          url,
          auths: { primary: bearerApiKeyAuth([`${new URL(url).origin}/**`]) },
        }),
      );
      await giveIntegration(ctx, DOCS, { tools: ["search"] });
      await connected(DOCS);
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un");
      expect(told(requests[0]!)).toContain("wait for the approval of someone who manages");
      const [stored] = await db.select().from(integrationToolSnapshots);
      await insertToolApprovals(
        { orgId: ctx.orgId, packageId: DOCS },
        stored!.tools.map(({ name, fingerprint }) => ({ toolName: name, fingerprint })),
      );
      await chat.say(id, "deux");
      expect(toolNames(requests[1]!)).toContain("acme_docs__search");
      expect(told(requests[1]!)).toBeUndefined();
    });
  });

  describe("a local one whose stored listing gives none of its tools", () => {
    const told = (request: ModelRequest) =>
      systemTextOf(request)
        .split("\n")
        .find((line) => line.startsWith(`The integration \`${SHELL}\``));
    /** Says `text`, its sandbox closed after it; what the model was sent. */
    async function said(fake: FakeSandbox, text: string) {
      const { requests } = script(() => "Vu.");
      expect((await chat.say(id, text)).status).toBe("success");
      await waitUntil("the sandbox closed", async () => !fake.running());
      return requests[0]!;
    }

    for (const [what, selection, first, why] of [
      ["every tool, the first listing empty", "*", [], "did not start"],
      ["a tool the first listing lacks", ["exec"], [{ name: "other" }], "no longer offers"],
    ] as const) {
      it(`${what}: is listed again until it gives one, then no more`, async () => {
        const tools: Record<string, { name: string }[]> = { [SHELL]: [...first] };
        const fake = useSandbox({ tools });
        await giveLocal(SHELL, { tools: selection === "*" ? "*" : [...selection] });
        const without = await said(fake, "un");
        expect(held(without)).toEqual([]);
        expect(told(without)).toContain(why);
        tools[SHELL] = [{ name: "exec" }];
        for (const text of ["deux", "trois"]) {
          const request = await said(fake, text);
          expect(held(request)).toEqual(["acme_shell__exec"]);
          expect(told(request)).toBeUndefined();
          expect(fake.starts).toHaveLength(2);
        }
      });
    }

    it("starts for nothing when it is asked for its api_call alone", async () => {
      const auths = { primary: bearerApiKeyAuth(["https://api.example.com/**"]) };
      const { _meta } = apiIntegrationManifest({
        name: SHELL,
        auths,
        apiCall: { authKey: "primary" },
      }) as { _meta?: Record<string, unknown> };
      await seedProxyIntegration(home, {
        ...localIntegrationManifest({ name: SHELL, auths }),
        _meta,
      } as IntegrationManifest);
      await connected(SHELL);
      const fake = useSandbox();
      await giveIntegration(ctx, SHELL, { tools: ["api_call"] });
      const alone = await said(fake, "un");
      expect(held(alone)).toEqual(["acme_shell__api_call"]);
      expect(told(alone)).toBeUndefined();
      expect(missingOf(alone)).not.toContain(SHELL);
      expect(fake.starts).toEqual([]);

      // Asked for a tool of its server, it is listed.
      await giveIntegration(ctx, SHELL, { tools: ["api_call", "exec"] });
      expect(held(await said(fake, "deux")).sort()).toEqual([
        "acme_shell__api_call",
        "acme_shell__exec",
      ]);
      expect(fake.starts).toHaveLength(1);
    });
  });

  describe("a local one that declares no tool, on a closed catalog", () => {
    it("is never reviewed: what a message lists asks for no approval and changes no run", async () => {
      const definitions = {
        [SHELL]: { exec: { description: "v1", inputSchema: { type: "object" as const } } },
      };
      const fake = useSandbox({ definitions });
      await giveLocal(SHELL, { tools: ["exec"] }, false);
      const { requests } = script(() => "Vu.");
      await chat.say(id, "zéro");
      await closed(fake);
      await drainAudits(5_000);
      const [stored] = await db.select().from(integrationToolSnapshots);
      expect(stored!.tools.map(({ name }) => name)).toEqual(["exec"]);
      expect(await db.select().from(notifications)).toEqual([]);

      const policy = `/api/org-integrations/${SHELL}/tool-policy`;
      const headers = { ...authHeaders(ctx), "Content-Type": "application/json" };
      const read = await getTestApp().request(policy, { headers });
      expect(await read.json()).toMatchObject({ listed: [], tools: [] });
      const { name, fingerprint } = stored!.tools[0]!;
      const approved = await getTestApp().request(`${policy}/approvals`, {
        method: "POST",
        headers,
        body: JSON.stringify({ tools: [{ name, fingerprint }] }),
      });
      expect(approved.status).toBe(409);

      // Its definition moves with no version of its own: said once, then a call goes through.
      definitions[SHELL].exec.description = "v2";
      const { requests: moved } = script(({ messages }) =>
        messages.filter(({ role }) => role === "tool").length === 2
          ? "Vu."
          : [{ name: "acme_shell__exec", arguments: {} }],
      );
      await chat.say(id, "un");
      expect(held(moved[0]!)).toEqual(["acme_shell__exec"]);
      expect(fake.calls).toHaveLength(1);
      expect(held(requests[0]!)).toEqual(["acme_shell__exec"]);

      await seedPublishedVersion(SHELL, "1.1.0");
      expect(await ofRun(["exec"])).toEqual(["acme_shell__exec"]);
    });
  });

  describe("a local one whose new version serves one more tool", () => {
    let fake: FakeSandbox;
    /** Its tools in the sandbox, as the version published last serves them. */
    const tools: Record<string, { name: string }[]> = {};

    /** The message before has listed `1.0.0`, whose sandbox is closed; `1.1.0` adds `deploy`. */
    beforeEach(async () => {
      tools[SHELL] = [{ name: "exec" }];
      fake = useSandbox({ tools });
      await giveLocal();
      script(() => "Vu.");
      await chat.say(id, "zéro");
      await closed(fake);
      await chat.say(id, "un");
      expect(fake.starts).toHaveLength(1);
      await seedPublishedVersion(SHELL, "1.1.0");
      tools[SHELL] = [{ name: "exec" }, { name: "deploy" }];
    });

    it("a run waits for its sandbox's report, whatever a message listed", async () => {
      expect((await ofRun("*")).sort()).toEqual(["acme_shell__deploy", "acme_shell__exec"]);
      expect(await ofRun(["deploy"])).toEqual(["acme_shell__deploy"]);
      expect(fake.starts).toHaveLength(3);
      // It lists for nobody.
      const [stored] = await db.select().from(integrationToolSnapshots);
      expect(stored!.tools.map(({ name }) => name)).toEqual(["exec"]);
    });

    it("a message lists it anew, once", async () => {
      const { requests } = script(() => "Vu.");
      await chat.say(id, "deux");
      expect(held(requests[0]!).sort()).toEqual(["acme_shell__deploy", "acme_shell__exec"]);
      expect(fake.starts).toHaveLength(2);
      await chat.say(id, "trois");
      expect(held(requests[1]!)).toHaveLength(2);
      expect(fake.starts).toHaveLength(2);
    });

    it("a message on the version before starts its own sandbox, and lists for nobody", async () => {
      const on = async (version: string) => {
        await giveIntegration(ctx, SHELL, { tools: "*", version });
        const { requests } = script(() => "Vu.");
        await chat.say(id, version);
        await waitUntil("the sandbox closed", async () => !fake.running());
        return held(requests[0]!).sort();
      };
      const both = ["acme_shell__deploy", "acme_shell__exec"];
      const older = [{ name: "exec" }];
      const latest = tools[SHELL]!;
      // The listing stored is the version before's, whoever reads it.
      expect(await on("^1.0.0")).toEqual(both);
      expect(fake.starts).toHaveLength(2);
      tools[SHELL] = older;
      expect(await on("1.0.0")).toEqual(["acme_shell__exec"]);
      expect(fake.starts).toHaveLength(3);
      tools[SHELL] = latest;
      expect(await on("^1.0.0")).toEqual(both);
      expect(fake.starts).toHaveLength(3);
    });
  });

  describe("the sandbox of its local ones", () => {
    const calls = (...names: string[]) => names.map((name) => ({ name, arguments: {} }));
    /** Answers with calls of `names`, then `after` once they have returned. */
    const calling = (names: string[], after: (signal: AbortSignal) => string | Promise<string>) =>
      script(({ messages }, signal) =>
        messages.at(-1)!.role === "tool" ? after(signal) : calls(...names),
      );

    /** The shell and the files on the list, their tools known: a message has listed them. */
    async function known(options: FakeSandboxOptions = {}) {
      const fake = useSandbox(options);
      await giveLocal();
      await giveLocal(FILES);
      script(() => "Vu.");
      await chat.say(id, "zéro");
      await closed(fake);
      expect(fake.starts).toHaveLength(1);
      fake.starts.length = 0;
      fake.stops.length = 0;
      fake.requests.length = 0;
      return fake;
    }

    it("starts for no message that calls none", async () => {
      const fake = await known();
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un");
      expect(toolNames(requests[0]!)).toEqual(
        expect.arrayContaining(["acme_shell__exec", "acme_files__list"]),
      );
      await waitForRunPipelineSettled();
      expect(fake.starts).toEqual([]);
      expect(fake.requests).toEqual([]);
    });

    it("starts once for two calls at the same time, and ends with the message", async () => {
      const fake = await known();
      calling(["acme_shell__exec", "acme_files__list"], () => "Fait.");
      expect((await chat.say(id, "un")).status).toBe("success");
      expect(fake.calls.map(({ name }) => name).toSorted()).toEqual([
        "acme_files__list",
        "acme_shell__exec",
      ]);
      expect(fake.starts).toHaveLength(1);
      await closed(fake);
    });

    it("is closed when the person stops the message", async () => {
      const fake = await known();
      const called = Promise.withResolvers<void>();
      calling(["acme_shell__exec"], async (signal) => {
        called.resolve();
        await hang(signal);
        return "";
      });
      const runId = await chat.accepted(id, "un");
      await called.promise;
      expect(fake.running()).toBe(true);
      expect((await chat.request(`/sessions/${id}/stop`, "POST")).ok).toBe(true);
      await runEnded(runId);
      await closed(fake);
    });

    it("hands over the calls it holds before the message ends", async () => {
      const statuses: string[] = [];
      const fake = await known({
        intercept: async (_req, url) => {
          if (url.pathname !== "/calls/flush") return undefined;
          // As long as a slow drain: a message that does not wait for it is over by then.
          await Bun.sleep(300);
          const head = (await chat.row(id))!.headRunId!;
          const [run] = await db.select().from(runs).where(eq(runs.id, head));
          statuses.push(run!.status);
          return undefined;
        },
      });
      statuses.length = 0;
      calling(["acme_shell__exec"], () => "Fait.");
      expect((await chat.say(id, "un")).status).toBe("success");
      expect(statuses[0]).toBe("running");
      await closed(fake);
      // The other is its stop's own.
      expect(statuses).toHaveLength(2);
    });

    it.each(["while it answers", "while its sandbox hands its calls over"])(
      "holds no message the person stops %s",
      async (moment) => {
        const asked = Promise.withResolvers<void>();
        const handedOver = Promise.withResolvers<void>();
        let holding = false;
        const fake = await known({
          intercept: async (_req, url) => {
            if (!holding || url.pathname !== "/calls/flush") return undefined;
            asked.resolve();
            await handedOver.promise;
            return undefined;
          },
        });
        holding = true;
        const called = Promise.withResolvers<void>();
        const answering = moment === "while it answers";
        calling(["acme_shell__exec"], async (signal) => {
          called.resolve();
          if (answering) await hang(signal);
          return "Fait.";
        });
        try {
          const runId = await chat.accepted(id, "un");
          await (answering ? called : asked).promise;
          const stoppedAt = Date.now();
          expect((await chat.request(`/sessions/${id}/stop`, "POST")).ok).toBe(true);
          await runEnded(runId);
          expect(Date.now() - stoppedAt).toBeLessThan(CALL_JOURNAL_FLUSH_TIMEOUT_MS / 2);
        } finally {
          handedOver.resolve();
        }
        await closed(fake);
      },
    );

    it("starts at once for one the assistant requires", async () => {
      const fake = await known();
      await giveIntegration(ctx, SHELL, { tools: "*", required: true });
      script(() => "Vu.");
      expect((await chat.say(id, "un")).status).toBe("success");
      expect(fake.starts).toHaveLength(1);
      await closed(fake);
    });

    it("fails the call when it cannot start, and the message answers", async () => {
      let full = false;
      await known({
        onStart: () => {
          if (full) throw new Error("no room");
        },
      });
      full = true;
      const { requests } = calling(["acme_shell__exec"], () => "Tant pis.");
      expect((await chat.say(id, "un")).status).toBe("success");
      expect(textOf(requests[1]!.messages.at(-1))).toContain("no room");
    });
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * Who reads a message of a conversation: its author, from the dashboard, while they reach every
 * space the conversation acted in; the conversation's own messages, through their tools. To anyone
 * else, whatever they read of the space's runs, it is a run that does not exist.
 *
 * Every operation of the API that names a run is driven here by every kind of caller, or says in
 * `NOT_A_READ` why it is not: a new one fails until it does. The message runs in the team space
 * where each of these callers reads an ordinary run of the same author, so that the rule alone
 * refuses them, not the reach of a personal space.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  chatSessions,
  files,
  runs,
  spaceMembers,
  type RunPlatformCeiling,
} from "@appstrate/db/schema";
import { buildOpenApiSpec } from "../../../src/openapi/index.ts";
import { openRunBearer } from "../../../src/lib/run-bearer.ts";
import { recordConnectionCalls } from "../../../src/services/credential-proxy/call-journal.ts";
import { createFileFromStream } from "../../../src/services/files.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { messageHeaders } from "../../helpers/message-headers.ts";
import { seedIntegrationConnection } from "../../helpers/run-connection-fixtures.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedRunLog,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { collectSSEEvents } from "../../helpers/sse.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";

const app = getTestApp();

const AGENT = "@doors/assistant";
const CRM = "@doors/crm";
const DAY_MS = 86_400_000;
const PERIOD = `start_date=${new Date(Date.now() - DAY_MS).toISOString()}&timezone=UTC&end_date=${new Date(Date.now() + DAY_MS).toISOString()}`;
const UNKNOWN = "run_0000000000000000";

type Headers = Record<string, string>;
interface Answer {
  status: number;
  body: string;
}

/** What a run named by a door carries, for the doors that name one of its rows. */
interface Subject {
  runId: string;
  fileId: string;
}

interface Door {
  /** The operation ids of the spec this door drives. */
  operations: string[];
  ask: (subject: Subject, headers: Headers) => Response | Promise<Response>;
  /** What an unknown run gets when it is not a 404: a list that is empty. */
  unknown?: "empty";
  /** Doors that take the dashboard's session or an API key in the URL, not a header. */
  stream?: true;
  /** The run must be in progress for its reader to be let through. */
  running?: true;
}

let ctx: TestContext;
/** The author: a member, so that they can lose a space, and `admin` of the team space. */
let author: TestContext;
let side: string;
let chatSessionId: string;
let connectionId: string;

const get = (path: string, headers: Headers) => app.request(path, { headers });
const send = (method: string, path: string, headers: Headers, body?: unknown) =>
  app.request(path, {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const org = (path: string) => `/api/orgs/${ctx.orgId}${path}`;

/** The doors that read or act on one named run, and those whose filter names one. */
const READS: Door[] = [
  { operations: ["getRun"], ask: ({ runId }, h) => get(`/api/runs/${runId}`, h) },
  { operations: ["getOrgRun"], ask: ({ runId }, h) => get(org(`/runs/${runId}`), h) },
  {
    operations: ["getRunTranscript"],
    ask: ({ runId }, h) => get(`/api/runs/${runId}/transcript`, h),
  },
  { operations: ["getRunProgress"], ask: ({ runId }, h) => get(`/api/runs/${runId}/progress`, h) },
  { operations: ["getResponse"], ask: ({ runId }, h) => get(`/api/responses/${runId}`, h) },
  {
    operations: ["cancelRun"],
    running: true,
    ask: ({ runId }, h) => send("POST", `/api/runs/${runId}/cancel`, h),
  },
  {
    operations: ["cancelResponse"],
    running: true,
    ask: ({ runId }, h) => send("POST", `/api/responses/${runId}/cancel`, h),
  },
  {
    operations: ["streamTranscript"],
    stream: true,
    ask: ({ runId }, h) => app.request(streamUrl(`/api/realtime/transcript?runId=${runId}`, h)),
  },
  {
    operations: ["listFiles"],
    unknown: "empty",
    ask: ({ runId }, h) => get(`/api/files?runId=${runId}`, h),
  },
  {
    operations: ["listOrgFiles"],
    unknown: "empty",
    ask: ({ runId }, h) => get(org(`/files?runId=${runId}`), h),
  },
  { operations: ["getFile"], ask: ({ fileId }, h) => get(`/api/files/${fileId}`, h) },
  { operations: ["getOrgFile"], ask: ({ fileId }, h) => get(org(`/files/${fileId}`), h) },
  {
    operations: ["getFileContent"],
    ask: ({ fileId }, h) => get(`/api/files/${fileId}/content`, h),
  },
  {
    operations: ["keepFile"],
    ask: ({ fileId }, h) => send("POST", `/api/files/${fileId}/keep`, h),
  },
  { operations: ["deleteFile"], ask: ({ fileId }, h) => send("DELETE", `/api/files/${fileId}`, h) },
  {
    operations: ["listConnectionCalls"],
    unknown: "empty",
    ask: ({ runId }, h) => get(`/api/integrations/calls?runId=${runId}`, h),
  },
  {
    operations: ["listOrgConnectionCalls"],
    unknown: "empty",
    ask: ({ runId }, h) => get(org(`/integrations/calls?runId=${runId}`), h),
  },
  {
    operations: ["getIntegrationUsage"],
    unknown: "empty",
    ask: ({ runId }, h) => get(`/api/integrations/${CRM}/usage?${PERIOD}&runId=${runId}`, h),
  },
  {
    operations: ["getOrgIntegrationUsage"],
    unknown: "empty",
    ask: ({ runId }, h) => get(org(`/integrations/${CRM}/usage?${PERIOD}&runId=${runId}`), h),
  },
];

/** The doors that open a message to no one: it is continued and replayed by the chat alone. */
const REFUSED: Door[] = [
  {
    operations: ["runAgent"],
    ask: ({ runId }, h) => send("POST", `/api/agents/${AGENT}/run`, h, { rerun_from: runId }),
  },
  {
    operations: ["runAgent"],
    ask: ({ runId }, h) =>
      send("POST", `/api/agents/${AGENT}/run`, h, {
        previous_response_id: runId,
        input: { message: "More" },
      }),
  },
  {
    operations: ["createResponse"],
    ask: ({ runId }, h) =>
      send("POST", "/api/responses", h, {
        model: AGENT,
        previous_response_id: runId,
        input: "More",
      }),
  },
  {
    // The journal's owner reads calls across organizations: it names no message to anyone.
    operations: ["listMyConnectionCalls"],
    unknown: "empty",
    ask: ({ runId }, h) => get(`/api/me/connections/${connectionId}/calls?runId=${runId}`, h),
  },
];

/** The other operations that name a run, and why none of them reads a message for its caller. */
const NOT_A_READ: Record<string, string> = {
  markRunRead: "answers 204 whatever the id; a message has no read mark to write",
  streamRun: "driven below: an unknown run opens a stream that carries nothing",
  listRuns:
    "origin, root and previous name the neighbours of the runs listed; see the lists' suite",
  listOrgRuns: "as listRuns",
  getOrgRunsSummary: "as listRuns",
  listAgentRuns: "as listRuns",
  runInline: "previous_response_id goes through the judgment `runAgent` is driven on",
  validateInlineRun: "as runInline",
  listAgentPersistence: "lists the agent's notes under their own rule; a run id only narrows them",
  listOrgAgentPersistence: "as listAgentPersistence",
  ingestRunEvent: "opened by a remote run's signing secret; a message has none",
  finalizeRemoteRun: "as ingestRunEvent",
  heartbeatRemoteRun: "as ingestRunEvent",
  extendRunSink: "opens on a remote run's sink; the platform runs its messages itself",
  runToolsMcpGet: "as ingestRunEvent",
  runToolsMcpPost: "as ingestRunEvent",
};

/** A stream's URL for the caller `headers` stand for: it takes an API key as a parameter. */
function streamUrl(path: string, headers: Headers): Request {
  const url = new URL(path, "http://localhost");
  url.searchParams.set("orgId", ctx.orgId);
  url.searchParams.set("spaceId", ctx.defaultSpaceId);
  const key = headers.Authorization?.replace("Bearer ", "");
  if (key) url.searchParams.set("token", key);
  return new Request(url.href, headers.Cookie ? { headers: { Cookie: headers.Cookie } } : {});
}

/** The answer of `door` for `subject`, less what differs from a request to the next. */
async function answer(door: Door, subject: Subject, headers: Headers): Promise<Answer> {
  const res = await door.ask(subject, headers);
  if (door.stream && res.ok) {
    await res.body?.cancel();
    return { status: res.status, body: "stream" };
  }
  const text = await res.text();
  return {
    status: res.status,
    body: text
      .replaceAll(subject.runId, "<run>")
      .replaceAll(subject.fileId, "<file>")
      .replaceAll(/req_[\w-]+/g, "<request>")
      .replaceAll(/"(from|to)":"[^"]+"/g, '"$1":"<time>"'),
  };
}

/** A run of the author, ordinary or a message, with a row behind each door. */
async function subjectOf(messageOf: string | null, status: "success" | "running" = "success") {
  const run = messageOf
    ? await seedMessage(author, AGENT, messageOf, { status })
    : await seedRun({
        packageId: AGENT,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: author.user.id,
        status,
        versionRef: "1.0.0",
      });
  if (!messageOf) {
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: run.id }, [
      { kind: "message", role: "user", parts: [{ type: "text", content: "Report" }] },
    ]);
  }
  await seedRunLog({ runId: run.id, orgId: ctx.orgId });
  const { row } = await createFileFromStream(
    { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
    run.id,
    { userId: author.user.id, endUserId: null },
    null,
    { name: "salary.txt", mime: "text/plain", body: new Blob(["secret"]).stream() },
  );
  await recordConnectionCalls([
    {
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      connectionId,
      integrationId: CRM,
      actor: { type: "user", id: author.user.id },
      apiKeyId: null,
      authMethod: "session",
      runId: run.id,
      chatSessionId: null,
      method: "GET",
      host: "crm.example.com",
      outcome: "200",
      durationMs: 5,
      requestId: "req_seed",
      calledAt: new Date(),
    },
  ]);
  return { runId: run.id, fileId: row.id };
}

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "doors" });
  author = await memberContext(ctx, "member", "admin");
  side = (await seedSpace({ orgId: ctx.orgId, name: "Side", visibility: "private" })).id;
  await seedSpaceMember({ spaceId: side, userId: author.user.id, presetRole: "admin" });
  await seedAgent({
    id: AGENT,
    orgId: ctx.orgId,
    homeSpaceId: ctx.defaultSpaceId,
    createdBy: author.user.id,
    draftManifest: {
      name: AGENT,
      version: "1.0.0",
      type: "agent",
      input: { schema: { type: "object", properties: { message: { type: "string" } } } },
    },
  });
  await seedPublishedVersion(AGENT, "1.0.0");
  await seedSpacePackage(ctx.defaultSpaceId, AGENT);
  await seedPackage({ id: CRM, orgId: ctx.orgId, type: "integration", source: "local" });
  await seedSpacePackage(ctx.defaultSpaceId, CRM);
  connectionId = await seedIntegrationConnection(author, CRM);
  chatSessionId = await seedConversation(author, { touched: [side] });
});

const SCOPES = [
  "runs:read",
  "runs:read-all",
  "runs:cancel",
  "agents:read",
  "agents:run",
  "files:read",
  "files:delete",
  "integrations:read",
  "integrations:configure",
];

async function apiKeyHeaders(): Promise<Headers> {
  const key = await seedApiKey({
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    createdBy: author.user.id,
    scopes: SCOPES,
  });
  return { Authorization: `Bearer ${key.rawKey}` };
}

async function toolHeaders(run: string, conversation: string | null): Promise<Headers> {
  const ceiling: RunPlatformCeiling = {
    permissions: null,
    spaceIds: null,
    chatSessionId: conversation,
  };
  const bearer = await openRunBearer({
    run: { id: run, ceiling },
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: author.user.id,
  });
  return {
    Authorization: bearer.authorization,
    "X-Org-Id": ctx.orgId,
    "X-Space-Id": ctx.defaultSpaceId,
  };
}

/** Everyone but the author on their dashboard; `streams`, those a stream's door can take. */
async function others(): Promise<{ name: string; headers: Headers; streams?: true }[]> {
  const key = await apiKeyHeaders();
  const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
  const elsewhere = await seedMessage(author, AGENT, await seedConversation(author));
  const ordinary = await seedRun({
    packageId: AGENT,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: author.user.id,
    status: "running",
  });
  return [
    { name: "an admin's session", headers: authHeaders(ctx), streams: true },
    { name: "the author's API key", headers: key, streams: true },
    {
      name: "the author's MCP token",
      headers: {
        ...(await mcpInstanceDispatchHeaders(app, author)),
        "X-Space-Id": ctx.defaultSpaceId,
      },
    },
    { name: "an end user", headers: { ...key, "Appstrate-User": endUser.id } },
    { name: "an ordinary run of the author", headers: await toolHeaders(ordinary.id, null) },
    // Launched by the conversation, it is told what its message told it, no more.
    {
      name: "a run the conversation launched",
      headers: await toolHeaders(ordinary.id, chatSessionId),
    },
    {
      name: "a message of another conversation",
      headers: await toolHeaders(elsewhere.id, elsewhere.messageSessionId),
    },
  ];
}

const nameOf = (door: Door, index: number) =>
  `${door.operations.join(", ")}${index < 0 ? "" : ` #${index}`}`;

describe("a message named by a door", () => {
  for (const door of READS) {
    it(`${nameOf(door, -1)}: its author alone passes`, async () => {
      const status = door.running ? "running" : "success";
      const message = await subjectOf(chatSessionId, status);
      const ghost = { runId: UNKNOWN, fileId: `file_${crypto.randomUUID()}` };

      const refused = async (name: string, headers: Headers) => {
        const got = await answer(door, message, headers);
        expect(got, name).toEqual(await answer(door, ghost, headers));
        // An end user is refused by the organization's doors before any run is looked for.
        if (!door.unknown) expect([403, 404], `${name}: ${got.body}`).toContain(got.status);
      };
      for (const { name, headers, streams } of await others()) {
        if (door.stream && !streams) continue;
        await refused(name, headers);
      }
      const inSide = and(eq(spaceMembers.spaceId, side), eq(spaceMembers.userId, author.user.id));
      await db.delete(spaceMembers).where(inSide);
      await refused("the author without one of its spaces", authHeaders(author));
      await seedSpaceMember({ spaceId: side, userId: author.user.id, presetRole: "admin" });

      // Untouched by everything above.
      const [kept] = await db
        .select({ status: runs.status, file: files.id })
        .from(runs)
        .innerJoin(files, eq(files.runId, runs.id))
        .where(eq(runs.id, message.runId));
      expect(kept).toEqual({ status, file: message.fileId });

      const read = await answer(door, message, authHeaders(author));
      expect(read.status, read.body).toBeLessThan(300);
      expect(read.body).not.toBe((await answer(door, ghost, authHeaders(author))).body);
    });

    it(`${nameOf(door, -1)}: an ordinary run of the same author is read by who reads the space`, async () => {
      const run = await subjectOf(null, door.running ? "running" : "success");
      const got = await answer(door, run, authHeaders(ctx));
      expect(got.status, got.body).toBeLessThan(300);
      expect(got.body).not.toBe(
        (await answer(door, { runId: UNKNOWN, fileId: "file_x" }, authHeaders(ctx))).body,
      );
    });
  }

  REFUSED.forEach((door, index) =>
    it(`${nameOf(door, index)}: passes no one, its author included`, async () => {
      const message = await subjectOf(chatSessionId);
      const ghost = { runId: UNKNOWN, fileId: `file_${crypto.randomUUID()}` };
      for (const { name, headers } of [
        { name: "the author's session", headers: authHeaders(author) },
        ...(await others()),
      ]) {
        const got = await answer(door, message, headers);
        expect(got, name).toEqual(await answer(door, ghost, headers));
        if (!door.unknown) expect([401, 403, 404], `${name}: ${got.body}`).toContain(got.status);
      }
      // The door does open on an ordinary run: the message is what is refused.
      const ordinary = await subjectOf(null);
      expect(await answer(door, ordinary, authHeaders(author))).not.toEqual(
        await answer(door, ghost, authHeaders(author)),
      );
    }),
  );

  it("opens its stream to its author alone, with its snapshot", async () => {
    const message = await subjectOf(chatSessionId, "running");
    const open = (headers: Headers) =>
      app.request(streamUrl(`/api/realtime/runs/${message.runId}`, headers));
    for (const { name, headers, streams } of await others()) {
      if (streams) expect((await open(headers)).status, name).toBe(404);
    }
    const res = await open(authHeaders(author));
    expect(res.status).toBe(200);
    const [snapshot] = await collectSSEEvents(res.body!, 1, { ignoreEvents: ["ping"] });
    expect(snapshot!.data).toContain(message.runId);
  });

  it("is read by the messages of its own conversation, through their tools", async () => {
    const message = await subjectOf(chatSessionId);
    const next = await seedMessage(author, AGENT, chatSessionId, { status: "running" });
    const headers = await toolHeaders(next.id, chatSessionId);
    for (const path of ["", "/transcript", "/progress"]) {
      expect((await get(`/api/runs/${message.runId}${path}`, headers)).status, path).toBe(200);
    }
    // While its author reaches every space the conversation acted in, as on their dashboard.
    await db.delete(spaceMembers).where(eq(spaceMembers.spaceId, side));
    expect((await get(`/api/runs/${message.runId}`, headers)).status).toBe(404);
  });

  it("serves its author what they wrote, to a role that does not read agents", async () => {
    const message = await subjectOf(chatSessionId);
    await db
      .update(spaceMembers)
      .set({ presetRole: "runner" })
      .where(
        and(eq(spaceMembers.spaceId, ctx.defaultSpaceId), eq(spaceMembers.userId, author.user.id)),
      );
    const res = await get(`/api/runs/${message.runId}/transcript`, authHeaders(author));
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(text).toContain("What did I earn?");
  });

  it("keeps the instructions of the message from that role", async () => {
    const message = await subjectOf(chatSessionId);
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: message.runId }, [
      { kind: "message", role: "system", parts: [{ type: "text", content: "Be brief." }] },
    ]);
    const read = async () =>
      (await get(`/api/runs/${message.runId}/transcript`, authHeaders(author))).text();
    expect(await read()).toContain("Be brief.");
    await db
      .update(spaceMembers)
      .set({ presetRole: "runner" })
      .where(
        and(eq(spaceMembers.spaceId, ctx.defaultSpaceId), eq(spaceMembers.userId, author.user.id)),
      );
    expect(await read()).not.toContain("Be brief.");
  });

  it("acts in a space of its conversation only while its author may converse there", async () => {
    const spaceId = ctx.defaultSpaceId;
    const headers = messageHeaders(author, ctx.orgId, {
      permissions: ["agents:read", "chat:read", "chat:write", "mcp:read"],
      spaceIds: [spaceId],
      restricted: false,
    });
    const agents = () => get("/api/agents", { ...headers, "X-Space-Id": spaceId });
    expect((await agents()).status).toBe(200);
    // Which reads the space's agents, and holds no conversation.
    await db
      .update(spaceMembers)
      .set({ presetRole: "viewer" })
      .where(
        and(eq(spaceMembers.spaceId, ctx.defaultSpaceId), eq(spaceMembers.userId, author.user.id)),
      );
    expect((await get("/api/agents", authHeaders(author))).status).toBe(200);
    expect((await agents()).status).not.toBe(200);
  });

  it("goes with its conversation, not with its author's other runs", async () => {
    const message = await subjectOf(chatSessionId);
    const other = await subjectOf(null);
    await db.delete(chatSessions).where(eq(chatSessions.id, chatSessionId));
    expect((await get(`/api/runs/${message.runId}`, authHeaders(author))).status).toBe(404);
    expect((await get(`/api/runs/${other.runId}`, authHeaders(author))).status).toBe(200);
  });
});

describe("the operations that name a run", () => {
  const NAMES_A_RUN = /^(run_?id|rerun_from|previous_response_id|(root|origin)_run_id)$/i;

  it("are each driven above, or said not to read one", () => {
    const { paths } = buildOpenApiSpec() as unknown as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    const naming = new Set<string>();
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(item)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        const named = new Set<string>();
        const parameters = [item.parameters, operation.parameters].flat() as { name?: string }[];
        for (const parameter of parameters) if (parameter?.name) named.add(parameter.name);
        const body = JSON.stringify(operation.requestBody ?? {});
        for (const [, property] of body.matchAll(/"(\w+)":\{/g)) named.add(property!);
        if (
          /\/(runs|responses|files)\/\{/.test(path) ||
          [...named].some((name) => NAMES_A_RUN.test(name))
        ) {
          naming.add(operation.operationId as string);
        }
      }
    }
    const said = [
      ...[...READS, ...REFUSED].flatMap((door) => door.operations),
      ...Object.keys(NOT_A_READ),
    ];
    expect([...naming].sort()).toEqual([...new Set(said)].sort());
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * An API key naming an end-user (`Appstrate-User`) reads that end-user's runs, as the end-user's
 * own token does. The token can never carry `runs:read-all` (the space-wide read), so the key
 * loses it under that name, whatever its scopes, and keeps `runs:read`.
 *
 * The fixture: one key scoped `runs:read-all` (never `runs:read` by name), created by the org's
 * owner, two end-users and one member of the space, each with one run. The same key without the
 * header, the owner's session and a key scoped `runs:read` alone are the controls.
 */

import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { files, runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedPublishedVersion,
  seedRun,
  seedSchedule,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { recordRunFinished } from "../../../src/services/state/run-reads.ts";
import { activeSubscriberCount, initRealtime } from "../../../src/services/realtime.ts";

const app = getTestApp();
await registerTestPlatformApp();

const AGENT_ID = "@eukey/agent";
const AGENT_PATH = `${encodeURIComponent("@eukey")}/agent`;

/** The key's scopes: the space-wide run read and what the surfaces below take besides it. */
const KEY_SCOPES = [
  "runs:read-all",
  "runs:delete",
  "runs:cancel",
  "files:read",
  "schedules:read",
  // With `runs:read-all`, what replaying another's run takes (`continuesRun`).
  "agents:read",
  "agents:run",
  "mcp:read",
  "mcp:invoke",
];

interface Listed {
  data: { id: string }[];
}

let owner: TestContext;
let operator: TestContext;
let firstEndUser: string;
let secondEndUser: string;
let runFirst: string;
let runSecond: string;
let runMember: string;
let keyRaw: string;

/** The key's headers, acting for `endUserId` when one is given. */
function keyHeaders(endUserId?: string, raw = keyRaw): Record<string, string> {
  return {
    Authorization: `Bearer ${raw}`,
    ...(endUserId ? { "Appstrate-User": endUserId } : {}),
  };
}

async function keyScoped(scopes: string[]): Promise<string> {
  return (
    await seedApiKey({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      createdBy: owner.user.id,
      scopes,
    })
  ).rawKey;
}

async function listed(path: string, headers: Record<string, string>): Promise<string[]> {
  const res = await app.request(path, { headers });
  expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200);
  return ((await res.json()) as Listed).data.map((row) => row.id).sort();
}

/** A published output of `runId`, carrying its run's attribution as a published file does. */
async function seedOutput(
  runId: string,
  attribution: { userId?: string; endUserId?: string },
): Promise<string> {
  const id = `file_${crypto.randomUUID()}`;
  await db.insert(files).values({
    id,
    orgId: owner.orgId,
    spaceId: owner.defaultSpaceId,
    purpose: "agent_output",
    runId,
    storageKey: `files/${id}.txt`,
    name: `${id}.txt`,
    mime: "text/plain",
    size: 3,
    sha256: "a".repeat(64),
    ...attribution,
  });
  return id;
}

const common = () => ({
  packageId: AGENT_ID,
  orgId: owner.orgId,
  spaceId: owner.defaultSpaceId,
});

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext({ orgSlug: "eukey" });
  operator = await memberContext(owner, "member", "operator");
  await seedAgent({
    id: AGENT_ID,
    orgId: owner.orgId,
    homeSpaceId: owner.defaultSpaceId,
    createdBy: owner.user.id,
    draftManifest: {
      name: AGENT_ID,
      version: "0.1.0",
      type: "agent",
      // A declared file field: an `appfile://` input then goes through the file ACL.
      input: {
        schema: {
          type: "object",
          properties: {
            attachment: { type: "string", format: "uri", contentMediaType: "text/plain" },
          },
        },
      },
    },
  });
  await seedPublishedVersion(AGENT_ID, "0.1.0");
  await seedSpacePackage(owner.defaultSpaceId, AGENT_ID);
  firstEndUser = (await seedEndUser({ orgId: owner.orgId, spaceId: owner.defaultSpaceId })).id;
  secondEndUser = (await seedEndUser({ orgId: owner.orgId, spaceId: owner.defaultSpaceId })).id;
  runFirst = (await seedRun({ ...common(), status: "failed", endUserId: firstEndUser })).id;
  runSecond = (await seedRun({ ...common(), status: "failed", endUserId: secondEndUser })).id;
  runMember = (await seedRun({ ...common(), status: "failed", userId: operator.user.id })).id;
  keyRaw = await keyScoped(KEY_SCOPES);
});

describe("an API key acting for an end-user reads that end-user's runs", () => {
  it("lists the end-user's runs alone, space-wide and per agent", async () => {
    for (const path of ["/api/runs", `/api/agents/${AGENT_PATH}/runs`]) {
      expect(await listed(path, keyHeaders(firstEndUser))).toEqual([runFirst]);
      expect(await listed(path, keyHeaders(secondEndUser))).toEqual([runSecond]);
    }
  });

  it("keeps runs:read when the key holds runs:read-all alone", async () => {
    const onlyReadAll = await keyScoped(["runs:read-all"]);
    expect(await listed("/api/runs", keyHeaders(firstEndUser, onlyReadAll))).toEqual([runFirst]);
    const own = await app.request(`/api/runs/${runFirst}`, {
      headers: keyHeaders(firstEndUser, onlyReadAll),
    });
    expect(own.status).toBe(200);
  });

  it("404s the detail and the transcript of every other run", async () => {
    const headers = keyHeaders(firstEndUser);
    for (const runId of [runSecond, runMember]) {
      for (const suffix of ["", "/transcript"]) {
        const res = await app.request(`/api/runs/${runId}${suffix}`, { headers });
        expect(`${runId}${suffix}: ${res.status}`).toBe(`${runId}${suffix}: 404`);
      }
    }
    for (const suffix of ["", "/transcript"]) {
      const res = await app.request(`/api/runs/${runFirst}${suffix}`, { headers });
      expect(`${suffix}: ${res.status}`).toBe(`${suffix}: 200`);
    }
  });

  it("serves the files of the end-user's runs alone: list, detail and content", async () => {
    const fileFirst = await seedOutput(runFirst, { endUserId: firstEndUser });
    const fileSecond = await seedOutput(runSecond, { endUserId: secondEndUser });
    const fileMember = await seedOutput(runMember, { userId: operator.user.id });
    const headers = keyHeaders(firstEndUser);

    expect(await listed("/api/files", headers)).toEqual([fileFirst]);
    for (const id of [fileSecond, fileMember]) {
      expect((await app.request(`/api/files/${id}`, { headers })).status).toBe(404);
      const content = await app.request(`/api/files/${id}/content`, { headers });
      expect(content.status).toBe(404);
      expect((await content.json()) as { detail: string }).toMatchObject({
        detail: "File not found",
      });
    }
    expect((await app.request(`/api/files/${fileFirst}`, { headers })).status).toBe(200);
    // Past the ACL: the fixture wrote no bytes, so the storage answers this 404.
    const ownContent = await app.request(`/api/files/${fileFirst}/content`, { headers });
    expect((await ownContent.json()) as { detail: string }).toMatchObject({
      detail: "File content not found",
    });
    // The control: without the header, the key reads the space's files.
    expect(await listed("/api/files", keyHeaders())).toEqual(
      [fileFirst, fileSecond, fileMember].sort(),
    );
  });

  it("counts and lists a schedule's runs as the end-user's own", async () => {
    const schedule = await seedSchedule({
      ...common(),
      endUserId: secondEndUser,
      enabled: true,
    });
    const scheduled = (
      await seedRun({
        ...common(),
        endUserId: secondEndUser,
        scheduleId: schedule.id,
        status: "running",
        runNumber: 7,
      })
    ).id;
    const counters = async (headers: Record<string, string>) => {
      const res = await app.request(`/api/schedules/${schedule.id}`, { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { running_runs: number; last_run_number: number };
      return { running_runs: body.running_runs, last_run_number: body.last_run_number };
    };
    const path = `/api/schedules/${schedule.id}/runs`;

    expect(await counters(keyHeaders(firstEndUser))).toEqual({
      running_runs: 0,
      last_run_number: 0,
    });
    expect(await listed(path, keyHeaders(firstEndUser))).toEqual([]);
    // The control: without the header, the key reads every run of the schedule.
    expect(await counters(keyHeaders())).toEqual({ running_runs: 1, last_run_number: 7 });
    expect(await listed(path, keyHeaders())).toEqual([scheduled]);
  });

  it("keeps the end-user's notifications and read marks to its own runs", async () => {
    const scope = { orgId: owner.orgId, spaceId: owner.defaultSpaceId };
    for (const runId of [runFirst, runSecond, runMember]) await recordRunFinished(scope, runId);
    const headers = keyHeaders(firstEndUser);

    const feed = await app.request("/api/notifications", { headers });
    expect(feed.status).toBe(200);
    const notices = ((await feed.json()) as { data: { runId: string | null }[] }).data;
    expect(notices.map((notice) => notice.runId)).toEqual([runFirst]);
    expect(await listed("/api/runs?unread=true", headers)).toEqual([runFirst]);

    const marked = await app.request("/api/runs/read-all", { method: "PUT", headers });
    expect(marked.status).toBe(200);
    expect((await marked.json()) as { updated_count: number }).toEqual({ updated_count: 1 });
    // The other end-user's run is still unread for them.
    expect(await listed("/api/runs?unread=true", keyHeaders(secondEndUser))).toEqual([runSecond]);
  });

  it("extends the sink of the end-user's run alone", async () => {
    const openUntil = new Date(Date.now() + 600_000);
    const withOpenSink = async (endUserId: string) =>
      (
        await seedRun({
          ...common(),
          endUserId,
          status: "running",
          sinkSecretEncrypted: "encrypted-sink-secret",
          sinkExpiresAt: openUntil,
        })
      ).id;
    const own = await withOpenSink(firstEndUser);
    const foreign = await withOpenSink(secondEndUser);
    const extend = (runId: string) =>
      app.request(`/api/runs/${runId}/sink/extend`, {
        method: "PATCH",
        headers: { ...keyHeaders(firstEndUser), "Content-Type": "application/json" },
        body: JSON.stringify({ ttl_seconds: 3600 }),
      });
    const expiresAt = async (runId: string) => {
      const [row] = await db
        .select({ at: runs.sinkExpiresAt })
        .from(runs)
        .where(eq(runs.id, runId))
        .limit(1);
      return row!.at?.getTime();
    };

    expect((await extend(foreign)).status).toBe(404);
    expect(await expiresAt(foreign)).toBe(openUntil.getTime());
    expect((await extend(own)).status).toBe(200);
    expect(await expiresAt(own)).toBeGreaterThan(openUntil.getTime());
  });

  it("refuses the bulk deletion of an agent's runs, which takes runs:read-all", async () => {
    const path = `/api/agents/${AGENT_PATH}/runs`;
    const denied = await app.request(path, { method: "DELETE", headers: keyHeaders(firstEndUser) });
    expect(denied.status).toBe(403);
    expect((await denied.json()) as { code: string }).toMatchObject({ code: "forbidden" });
    expect(await listed("/api/runs", keyHeaders())).toEqual(
      [runFirst, runSecond, runMember].sort(),
    );
    // The control: the same key without the header deletes them.
    const allowed = await app.request(path, { method: "DELETE", headers: keyHeaders() });
    expect(allowed.status).toBe(200);
    expect((await allowed.json()) as { deleted_count: number }).toMatchObject({ deleted_count: 3 });
  });

  it("cancels the end-user's run alone", async () => {
    const cancel = (runId: string) =>
      app.request(`/api/runs/${runId}/cancel`, {
        method: "POST",
        headers: keyHeaders(firstEndUser),
      });
    for (const runId of [runSecond, runMember]) expect((await cancel(runId)).status).toBe(404);
    // Its own run is read: terminal, it is refused on its state, not hidden.
    expect((await cancel(runFirst)).status).toBe(409);
  });

  it("replays the end-user's run alone with rerun_from", async () => {
    const rerun = (runId: string) =>
      app.request(`/api/agents/${AGENT_PATH}/run`, {
        method: "POST",
        headers: { ...keyHeaders(firstEndUser), "Content-Type": "application/json" },
        body: JSON.stringify({ rerun_from: runId }),
      });
    for (const runId of [runSecond, runMember]) {
      const res = await rerun(runId);
      expect(res.status).toBe(404);
      expect((await res.json()) as { detail: string }).toMatchObject({ detail: "Run not found" });
    }
    // Its own run is read: the launch goes past it and stops at the model this org lacks.
    const own = await rerun(runFirst);
    expect((await own.json()) as { code: string }).toMatchObject({ code: "model_not_configured" });
  });

  it("takes the files of the end-user's runs alone as a run input", async () => {
    const fileFirst = await seedOutput(runFirst, { endUserId: firstEndUser });
    const fileSecond = await seedOutput(runSecond, { endUserId: secondEndUser });
    const fileMember = await seedOutput(runMember, { userId: operator.user.id });
    const launch = (fileId: string) =>
      app.request(`/api/agents/${AGENT_PATH}/run`, {
        method: "POST",
        headers: { ...keyHeaders(firstEndUser), "Content-Type": "application/json" },
        body: JSON.stringify({ input: { attachment: `appfile://${fileId}` } }),
      });
    for (const fileId of [fileSecond, fileMember]) {
      const res = await launch(fileId);
      expect(res.status).toBe(404);
      expect((await res.json()) as { detail: string }).toMatchObject({
        detail: `File '${fileId}' not found`,
      });
    }
    // Its own file passes the ACL and stops at the bytes this fixture never wrote.
    const own = await launch(fileFirst);
    expect((await own.json()) as { detail: string }).toMatchObject({
      detail: `File '${fileFirst}' content is missing`,
    });
  });

  it("follows the end-user through the organization's MCP endpoint", async () => {
    const invoke = async (args: Record<string, unknown>) => {
      const res = await app.request(`/api/mcp/o/${owner.orgId}`, {
        method: "POST",
        headers: {
          ...keyHeaders(firstEndUser),
          "content-type": "application/json",
          Accept: MCP_ACCEPT,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "invoke_operation", arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const envelope = (await res.json()) as JsonRpcEnvelope;
      const content = envelope.result?.content as Array<{ text: string }>;
      return JSON.parse(content[0]!.text) as { status: number; body: Record<string, unknown> };
    };
    // The key pins the connection to its space: the calls name none.
    const list = await invoke({ operation_id: "listRuns" });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect((list.body.data as { id: string }[]).map((row) => row.id)).toEqual([runFirst]);
    for (const id of [runSecond, runMember]) {
      const foreign = await invoke({ operation_id: "getRun", path_params: { id } });
      expect(foreign.status).toBe(404);
    }
    const own = await invoke({ operation_id: "getRun", path_params: { id: runFirst } });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
  });

  it("follows the end-user through the MCP endpoint's dispatches", async () => {
    const endpoint = `/api/mcp/o/${owner.orgId}/s/${owner.defaultSpaceId}`;
    const invoke = async (headers: Record<string, string>, args: Record<string, unknown>) => {
      const res = await app.request(endpoint, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", Accept: MCP_ACCEPT },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "invoke_operation", arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const envelope = (await res.json()) as JsonRpcEnvelope;
      const content = envelope.result?.content as Array<{ text: string }>;
      return JSON.parse(content[0]!.text) as { status: number; body: Record<string, unknown> };
    };
    const ids = (answer: { body: Record<string, unknown> }) =>
      (answer.body.data as { id: string }[]).map((row) => row.id).sort();
    const asFirst = keyHeaders(firstEndUser);

    const list = await invoke(asFirst, { operation_id: "listRuns" });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(ids(list)).toEqual([runFirst]);
    const foreign = await invoke(asFirst, {
      operation_id: "getRun",
      path_params: { id: runSecond },
    });
    expect(foreign.status).toBe(404);
    const bulk = await invoke(asFirst, {
      operation_id: "deleteAgentRuns",
      path_params: { scope: "@eukey", name: "agent" },
    });
    expect(bulk.status, JSON.stringify(bulk.body)).toBe(403);
    expect(bulk.body).toMatchObject({ code: "forbidden" });
    // The control: without the header, the dispatch reads the space's runs.
    expect(ids(await invoke(keyHeaders(), { operation_id: "listRuns" }))).toEqual(
      [runFirst, runSecond, runMember].sort(),
    );
  });
});

describe("an Appstrate-User header that names no one", () => {
  it("is refused as a malformed id, on REST and on the MCP endpoint", async () => {
    for (const value of ["", "   "]) {
      const headers = { ...keyHeaders(), "Appstrate-User": value };
      const rest = await app.request("/api/runs", { headers });
      expect(`${JSON.stringify(value)}: ${rest.status}`).toBe(`${JSON.stringify(value)}: 400`);
      expect((await rest.json()) as Record<string, unknown>).toMatchObject({
        code: "invalid_end_user_id",
        param: "Appstrate-User",
      });
      const mcp = await app.request(`/api/mcp/o/${owner.orgId}/s/${owner.defaultSpaceId}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", Accept: MCP_ACCEPT },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "invoke_operation", arguments: { operation_id: "listRuns" } },
        }),
      });
      expect(mcp.status).toBe(400);
      expect((await mcp.json()) as Record<string, unknown>).toMatchObject({
        code: "invalid_end_user_id",
      });
    }
    // The control: without the header, the key reads the space's runs.
    expect(await listed("/api/runs", keyHeaders())).toEqual(
      [runFirst, runSecond, runMember].sort(),
    );
  });

  it("is refused as a header not taken under a session", async () => {
    const res = await app.request("/api/runs", {
      headers: authHeaders(owner, { "Appstrate-User": "" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      code: "header_not_allowed",
      param: "Appstrate-User",
    });
  });
});

describe("the callers the rule leaves as they are", () => {
  it("the key without the header, a member holding runs:read-all, a key scoped runs:read", async () => {
    const everyRun = [runFirst, runSecond, runMember].sort();
    expect(await listed("/api/runs", keyHeaders())).toEqual(everyRun);
    expect(await listed("/api/runs", authHeaders(owner))).toEqual(everyRun);
    const readOnly = await keyScoped(["runs:read"]);
    expect(await listed("/api/runs", keyHeaders(firstEndUser, readOnly))).toEqual([runFirst]);
    expect(await listed("/api/runs", keyHeaders(undefined, readOnly))).toEqual([]);
  });
});

describe("the live streams take no Appstrate-User", () => {
  beforeAll(async () => {
    await initRealtime();
  });

  const SSE_ACCEPT = { Accept: "text/event-stream" };

  /** `path` refused with the pipeline's answer to the header, before any stream registers. */
  async function expectRefused(path: string, headers: Record<string, string>): Promise<void> {
    const before = activeSubscriberCount();
    const res = await app.request(path, { headers: { ...SSE_ACCEPT, ...headers } });
    const opened = res.headers.get("Content-Type")?.includes("text/event-stream") ?? false;
    // An open stream has no end to read: released, then reported.
    if (opened) await res.body?.cancel();
    expect(`${path}: opened ${opened}`).toBe(`${path}: opened false`);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      status: 400,
      code: "header_not_allowed",
      param: "Appstrate-User",
    });
    expect(activeSubscriberCount()).toBe(before);
  }

  it("refuses the header on every stream, for a key as for a session", async () => {
    const asFirst = { "Appstrate-User": firstEndUser };
    const sessionQuery = `orgId=${owner.orgId}&spaceId=${owner.defaultSpaceId}`;
    const spaceStreams = [
      "/api/realtime/runs",
      `/api/realtime/runs/${runFirst}`,
      `/api/realtime/agents/${encodeURIComponent(AGENT_ID)}/runs`,
      `/api/realtime/transcript?runId=${runFirst}`,
    ];
    const withQuery = (path: string, query: string) =>
      `${path}${path.includes("?") ? "&" : "?"}${query}`;
    for (const path of spaceStreams) {
      await expectRefused(withQuery(path, `token=${keyRaw}`), asFirst);
      await expectRefused(withQuery(path, sessionQuery), { Cookie: owner.cookie, ...asFirst });
    }
    await expectRefused("/api/realtime/changes", { Cookie: owner.cookie, ...asFirst });
    await expectRefused(`/api/orgs/${owner.orgId}/realtime`, { Cookie: owner.cookie, ...asFirst });
  });

  it("opens the same key's stream without the header", async () => {
    const res = await app.request(`/api/realtime/runs?token=${keyRaw}`, { headers: SSE_ACCEPT });
    expect(res.status, res.status === 200 ? "" : await res.text()).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    await res.body?.cancel();
  });
});

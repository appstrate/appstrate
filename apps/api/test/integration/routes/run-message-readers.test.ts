// SPDX-License-Identifier: Apache-2.0

/**
 * Who, among the readers of a run, reads its message, the names of its files and the history reported
 * with it: who may read its agent, and who wrote it from the app. The others are told there is one.
 */

import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { runs } from "@appstrate/db/schema";
import type { EnrichedRun } from "@appstrate/shared-types";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  inSpace,
  invokeOperation,
  mcpAuthHeaders,
  mcpHeaders,
  mcpPath,
} from "../../helpers/mcp.ts";
import { said, seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { everyPermission, messageHeaders } from "../../helpers/message-headers.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import {
  inlineAgentManifest,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import {
  created,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import { seedApiKey, seedEndUser, seedRun, seedSchedule, seedUpload } from "../../helpers/seed.ts";

const app = getTestApp();

const TEXT = "What I asked";
/** A message of a text alone, as recorded. */
const WORDS = { text: TEXT, files: [] };
const HISTORY = [{ role: "user" as const, content: "Before" }];
const LAUNCHES = ["agents:run", "runs:read", "files:read"];
const TAKES_FILES = { "dev.appstrate/interaction": { message: { attachments: true } } };

/** What a reader is served of a message, wherever they read its run and its files. */
const served = (name: string, mime_type: string) => ({
  message: {
    text: TEXT,
    files: [{ uri: expect.stringMatching(/^appfile:\/\/file_/), name, mime_type, size: 8 }],
  },
  message_withheld: false,
  reported_history: null,
  counted: 1,
  listed: [name],
});
const WHOLE = served("notes.txt", "text/plain");
/** To another person: the name of an upload is its creator's alone, on the message as on the file. */
const TO_ANOTHER = served("file", "application/octet-stream");
type UserParts = Extract<TranscriptEntryBody, { kind: "message"; role: "user" }>["parts"];
const WITHHELD = {
  message: null,
  message_withheld: true,
  reported_history: null,
  counted: 0,
  listed: [],
};

describe("the readers of the message of a run", () => {
  /** Reads the agent. */
  let owner: TestContext;
  /** Launches it without reading it. */
  let runner: TestContext;
  /** Reads everyone's runs, not the agent. */
  let supervisor: TestContext;
  let agent: string;
  let restoreSystemPackages: () => void;

  beforeAll(registerTestPlatformApp);
  scriptedRuns(() => restoreSystemPackages());

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    owner = await createTestContext({ orgSlug: "readers" });
    runner = await memberContext(owner, "member", "runner");
    supervisor = await memberHolding(owner, ["runs:read", "runs:read-all", "files:read"]);
    await setDefaultModel(owner.orgId, await seedScriptedModel(owner.orgId));
    scriptModel(async () => "Done.");
    agent = "@readers/agent";
    await seedSchedulableAgent({
      id: agent,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: owner.user.id,
      manifest: {
        ...inlineAgentManifest(),
        name: agent,
        version: "1.0.0",
        author: "tester",
        _meta: TAKES_FILES,
      },
    });
  });

  const asRead = ({ message, message_withheld, reported_history, file_counts }: EnrichedRun) => ({
    message,
    message_withheld,
    reported_history,
    counted: file_counts.input,
  });

  /** What the bearer of `headers` is served of the message of `id`: the same by each read of it. */
  async function readBy(headers: Record<string, string>, id: string, ofOrg = true) {
    const read = async <T>(path: string) => {
      const res = await app.request(path, { headers });
      expect(res.status, path).toBe(200);
      return (await res.json()) as T;
    };
    const row = await read<EnrichedRun>(`/api/runs/${id}`);
    const run = asRead(row);
    const org = `/api/orgs/${owner.orgId}`;
    if (ofOrg) expect(asRead(await read(`${org}/runs/${id}`))).toEqual(run);
    const lists = ["/api/runs", ...(ofOrg ? [`${org}/runs`] : [])];
    if (!row.package_ephemeral) lists.push(`/api/agents/${row.packageId}/runs`);
    const queries = lists.map((list) => `${list}?include_messages=true`);
    if (row.scheduleId) queries.push(`/api/schedules/${row.scheduleId}/runs?limit=10`);
    for (const query of queries) {
      for (const fields of ["", "&fields=message,message_withheld,reported_history,file_counts"]) {
        const { data } = await read<{ data: EnrichedRun[] }>(query + fields);
        expect(asRead(data.find((listed) => listed.id === id)!), query + fields).toEqual(run);
      }
    }
    const names = async (path: string) =>
      (await read<{ data: { name: string }[] }>(path)).data.map(({ name }) => name);
    const listed = await names(`/api/files?runId=${id}`);
    for (const gallery of ["/api/files", ...(ofOrg ? [`${org}/files`] : [])]) {
      expect(await names(gallery), gallery).toEqual(listed);
    }
    return { ...run, listed };
  }

  const seen = (reader: TestContext, id: string) => readBy(authHeaders(reader), id);

  /** The owner previewing the role of the runner. */
  const previewed = () =>
    authHeaders(owner, {
      "X-View-As": `org_role=member; space=${owner.defaultSpaceId}; role=preset:runner`,
    });

  const written = async () => ({
    message: {
      text: TEXT,
      files: [await seedUpload(runner, { name: "notes.txt", text: "My notes" })],
    },
  });

  /** A launch of the agent by the bearer of `headers`. */
  async function launch(headers: Record<string, string>, body: Record<string, unknown>) {
    const run = await created<EnrichedRun>(
      await app.request(`/api/agents/${agent}/run`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    await waitForRunPipelineSettled();
    return run;
  }

  /** The same through the MCP endpoint. */
  async function launchByMcp(headers: Record<string, string>, body: Record<string, unknown>) {
    const launched = await invokeOperation(app, mcpPath(headers), mcpHeaders(headers), {
      operation_id: "runAgent",
      path_params: { scope: "@readers", name: "agent" },
      body,
    });
    expect(launched.status, JSON.stringify(launched.body)).toBe(201);
    await waitForRunPipelineSettled();
    return launched.body as unknown as EnrichedRun;
  }

  const keyOf = async (creator: TestContext, scopes: string[]) => {
    const { orgId, defaultSpaceId: spaceId, user } = creator;
    const { rawKey } = await seedApiKey({ orgId, spaceId, createdBy: user.id, scopes });
    return { Authorization: `Bearer ${rawKey}` };
  };

  it("are told of none on a run without", async () => {
    const { id } = await launch(authHeaders(runner), {});
    for (const reader of [runner, owner, supervisor]) {
      expect(await seen(reader, id)).toEqual({ ...WITHHELD, message_withheld: false });
    }
  });

  it("are who wrote it from the app and who reads the agent", async () => {
    const run = await launch(authHeaders(runner), await written());
    expect(asRead(run)).toMatchObject({ message: WHOLE.message, message_withheld: false });
    expect(await seen(runner, run.id)).toEqual(WHOLE);
    expect(await seen(owner, run.id)).toEqual(TO_ANOTHER);
    expect(await seen(supervisor, run.id)).toEqual(WITHHELD);
  });

  const APPLICATIONS = {
    "with their key": async () => launch(await keyOf(runner, LAUNCHES), await written()),
    "with their cookie, on the MCP endpoint": async () =>
      launchByMcp(mcpAuthHeaders(runner), await written()),
    "as a message of their assistant": async () =>
      launchByMcp(
        inSpace(
          messageHeaders(runner, runner.orgId, {
            permissions: everyPermission(),
            spaceIds: [runner.defaultSpaceId],
            chatSessionId: await seedConversation(runner),
          }),
          runner.defaultSpaceId,
        ),
        await written(),
      ),
  };
  for (const [how, write] of Object.entries(APPLICATIONS)) {
    it(`are not the person it was written for ${how}`, async () => {
      const run = await write();
      expect(asRead(run)).toMatchObject({ message: null, message_withheld: true, counted: 0 });
      expect(await seen(runner, run.id)).toEqual(WITHHELD);
      expect(await seen(owner, run.id)).toEqual(TO_ANOTHER);
    });
  }

  it("are not the person whose schedule sends it", async () => {
    const reader = await memberHolding(owner, [...LAUNCHES, "schedules:read"]);
    const { orgId, defaultSpaceId: spaceId } = owner;
    const actor = { orgId, spaceId, packageId: agent, userId: reader.user.id };
    const { id: scheduleId } = await seedSchedule(actor);
    const { id } = await seedRun({
      ...actor,
      scheduleId,
      status: "success",
      message: WORDS,
      messageAuthored: false,
    });
    const again = await launch(authHeaders(reader), { rerun_from: id });
    for (const run of [id, again.id]) {
      expect(await seen(reader, run)).toEqual(WITHHELD);
      expect(await seen(owner, run)).toMatchObject({ message: WORDS, message_withheld: false });
    }
  });

  it("are the end-user whose application may read the agent", async () => {
    const endUser = await seedEndUser({ orgId: owner.orgId, spaceId: owner.defaultSpaceId });
    const by = async (scopes: string[]) => ({
      ...(await keyOf(owner, scopes)),
      "Appstrate-User": endUser.id,
    });
    const launches = await by(LAUNCHES);
    const { id } = await launch(launches, { message: WORDS });
    expect(await readBy(launches, id, false)).toEqual(WITHHELD);
    const reads = await by([...LAUNCHES, "agents:read"]);
    expect(await readBy(reads, id, false)).toMatchObject({ message: WORDS });
  });

  it("are all those of an inline run", async () => {
    const run = await created<EnrichedRun>(
      await app.request("/api/runs/inline", {
        method: "POST",
        headers: { ...(await keyOf(owner, everyPermission())), "Content-Type": "application/json" },
        body: JSON.stringify({
          manifest: { ...inlineAgentManifest(), _meta: TAKES_FILES },
          prompt: "Answer.",
          message: {
            text: TEXT,
            files: [await seedUpload(owner, { name: "notes.txt", text: "My notes" })],
          },
        }),
      }),
    );
    await waitForRunPipelineSettled();
    expect(await seen(owner, run.id)).toEqual(WHOLE);
    expect(await seen(supervisor, run.id)).toEqual(TO_ANOTHER);
  });

  it("are the same under a role preview", async () => {
    const own = await launch(authHeaders(owner), { message: WORDS });
    expect(await readBy(previewed(), own.id)).toMatchObject({ message: WORDS });
    const ofApplication = await launch(await keyOf(owner, LAUNCHES), { message: WORDS });
    expect(await readBy(previewed(), ofApplication.id)).toEqual(WITHHELD);
  });

  it("are, in a conversation with the assistant, its author, who reads what they wrote", async () => {
    const conversation = await seedConversation(runner);
    const answered = said("assistant", "Done.");
    const sent = async (parts: UserParts) => {
      const entries = [{ kind: "message" as const, role: "user" as const, parts }, answered];
      return seen(runner, (await seedMessage(runner, agent, conversation, { entries })).id);
    };
    const uri = "appfile://file_attached";
    const file = { type: "file" as const, uri, mime_type: "text/plain" };
    const text = { type: "text" as const, content: ` ${TEXT}\n` };
    // Its files are the conversation's.
    const read = { ...WITHHELD, message_withheld: false };
    expect(await sent([text, { ...file, name: "notes.txt", size: 8 }])).toEqual({
      ...read,
      message: {
        text: text.content,
        files: [{ uri, name: "notes.txt", mime_type: "text/plain", size: 8 }],
      },
    });
    const card = { type: "integration_resumed" as const, name: "Gmail" };
    expect(await sent([card, text])).toEqual(read);
  });

  it("are given the history an application reported only when they read the agent", async () => {
    const { id } = await launch(authHeaders(runner), { message: WORDS });
    await db.update(runs).set({ reportedHistory: HISTORY }).where(eq(runs.id, id));
    expect(await seen(runner, id)).toMatchObject({
      message: WORDS,
      message_withheld: true,
      reported_history: null,
    });
    expect(await seen(owner, id)).toMatchObject({
      message: WORDS,
      message_withheld: false,
      reported_history: HISTORY,
    });
  });

  it("are told of a history reported without a message", async () => {
    const { id } = await launch(authHeaders(runner), {});
    await db.update(runs).set({ reportedHistory: HISTORY }).where(eq(runs.id, id));
    expect(await seen(runner, id)).toEqual(WITHHELD);
    expect(await seen(owner, id)).toMatchObject({
      message: null,
      message_withheld: false,
      reported_history: HISTORY,
    });
  });

  it("are told the same of what is withheld, whatever the fields they ask for", async () => {
    const message = { message: WORDS, messageAuthored: false };
    const history = { reportedHistory: HISTORY };
    const given = { nothing: {}, message, history, both: { ...message, ...history } };
    const { orgId, defaultSpaceId: spaceId } = owner;
    for (const [what, columns] of Object.entries(given)) {
      const { id } = await seedRun({
        packageId: agent,
        orgId,
        spaceId,
        userId: runner.user.id,
        status: "success",
        ...columns,
      });
      for (const reader of [supervisor, owner]) {
        const withheld = reader === supervisor && what !== "nothing";
        for (const beside of ["", "message,", "reported_history,", "message,reported_history,"]) {
          const fields = `id,${beside}message_withheld`;
          const res = await app.request(`/api/runs?fields=${fields}`, {
            headers: authHeaders(reader),
          });
          const { data } = (await res.json()) as { data: EnrichedRun[] };
          const flag = data.find((run) => run.id === id)?.message_withheld;
          expect(flag, `${what}, ${fields}`).toBe(withheld);
        }
      }
    }
  });

  describe("after a re-run", () => {
    const again = (rerun_from: string, headers: Record<string, string>, body = {}) =>
      launch(headers, { rerun_from, ...body });

    it("are who wrote it, whichever way they run it again", async () => {
      const { id } = await launch(authHeaders(runner), await written());
      const fromApp = await again(id, authHeaders(runner));
      expect(await seen(runner, fromApp.id)).toEqual(WHOLE);
      const byKey = await again(fromApp.id, await keyOf(runner, LAUNCHES));
      expect(await seen(runner, byKey.id)).toEqual(WHOLE);
    });

    it("are not who runs again what a colleague wrote", async () => {
      const { id } = await launch(authHeaders(runner), { message: WORDS });
      const theirs = await again(id, authHeaders(owner));
      expect(await seen(owner, theirs.id)).toMatchObject({ message: WORDS });
      expect(await readBy(previewed(), theirs.id)).toEqual(WITHHELD);
    });

    it("are not who runs again, from the app, what was written for them", async () => {
      const key = await keyOf(runner, LAUNCHES);
      const { id } = await launch(key, await written());
      const same = await again(id, authHeaders(runner));
      expect(await seen(runner, same.id)).toEqual(WITHHELD);
      expect(await seen(owner, same.id)).toEqual(TO_ANOTHER);

      const own = await again(id, authHeaders(runner), { message: WORDS });
      expect(await seen(runner, own.id)).toMatchObject({ message: WORDS });
      const replaced = await again(own.id, key, { message: WORDS });
      expect(await seen(runner, replaced.id)).toEqual(WITHHELD);
    });

    it("are not given the history that comes again, though they write the message themselves", async () => {
      const { id } = await launch(await keyOf(runner, LAUNCHES), { message: WORDS });
      await db.update(runs).set({ reportedHistory: HISTORY }).where(eq(runs.id, id));
      const own = { text: "My own words", files: [] };
      const withheld = { message_withheld: true, reported_history: null };
      for (const [body, message] of [
        [{}, null],
        [{ message: own }, own],
      ] as const) {
        const run = await again(id, authHeaders(runner), body);
        expect(run).toMatchObject({ message, ...withheld });
        expect(await seen(runner, run.id)).toMatchObject({ message, ...withheld });
        expect(await seen(owner, run.id)).toMatchObject({
          message: message ?? WORDS,
          message_withheld: false,
          reported_history: HISTORY,
        });
      }
      // The files of the message they wrote stay theirs.
      const files = await again(id, authHeaders(runner), await written());
      expect(await seen(runner, files.id)).toEqual({ ...WHOLE, ...withheld });
    });
  });
});

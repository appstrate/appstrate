// SPDX-License-Identifier: Apache-2.0

/**
 * The message a launch brings: recorded as it was sent, its files under the rules of a file field and
 * one budget with them, refused when the agent cannot take it. Who reads it afterwards:
 * `run-message-readers.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import {
  AGENT_MESSAGE_MAX_BYTES,
  REPORTED_MESSAGE_WEIGHT,
  type ReportedMessage,
} from "@appstrate/core/agent-message";
import { fileUri, parseFileUri } from "@appstrate/core/file-uri";
import type { RunStatusChangeParams } from "@appstrate/core/module";
import { fileLinks, files, runs, spacePackages, uploads } from "@appstrate/db/schema";
import { listObjects } from "@appstrate/db/storage";
import type { EnrichedRun } from "@appstrate/shared-types";
import { createFileFromStream } from "../../../src/services/files.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { RUN_WORKSPACE_BUCKET } from "../../../src/services/run-workspace-manifest.ts";
import { processStorageDeletionJobs } from "../../../src/services/storage-deletion.ts";
import {
  declaring,
  scriptedOrg,
  seedAgentOf,
  type Declared,
} from "../../helpers/agent-message-fixtures.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, memberContext, type TestContext } from "../../helpers/auth.ts";
import { db } from "../../helpers/db.ts";
import { withEnv } from "../../helpers/env.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { created, postJson, runEnded, scriptModel, taskOf } from "../../helpers/scripted-model.ts";
import { seedPublishedVersion, seedRun, seedUpload } from "../../helpers/seed.ts";
import { getDiscoveredModules, withModules } from "../../helpers/test-modules.ts";

const app = getTestApp();

const TEXT = { type: "string" };
const FILE = { type: "string", format: "uri", contentMediaType: "text/plain" };

type Problem = {
  status: number;
  code: string;
  param?: string;
  detail: string;
  errors?: { field: string; code: string; message: string }[];
};

describe("the message of a launch", () => {
  let ctx: TestContext;
  scriptedOrg("runmessage", (each) => (ctx = each));

  /** An agent of the space, published. */
  const seedAgent = (declared: Declared, name?: string) =>
    seedAgentOf(ctx, declaring(declared), name);

  const upload = (name = "notes.txt", text = "My notes") => seedUpload(ctx, { name, text });

  /** A stored file its person may read, whoever is given it: the output of an earlier run of theirs. */
  async function storedFile(name = "report.txt", text = "The report"): Promise<string> {
    const { orgId, defaultSpaceId: spaceId, user } = ctx;
    const { id } = await seedRun({
      packageId: null,
      orgId,
      spaceId,
      userId: user.id,
      status: "success",
    });
    const body = new Blob([text]).stream();
    const { row } = await createFileFromStream(
      { orgId, spaceId },
      id,
      { userId: user.id, endUserId: null },
      null,
      { name, mime: "text/plain", body },
    );
    return fileUri(row.id);
  }

  const launch = (agent: string, body: Record<string, unknown>) =>
    postJson(ctx, `/api/agents/${agent}/run`, body);

  const launched = async (agent: string, body: Record<string, unknown>) =>
    created<EnrichedRun>(await launch(agent, body));

  async function read<T>(path: string): Promise<T> {
    const res = await app.request(path, { headers: authHeaders(ctx) });
    expect(res.status, path).toBe(200);
    return (await res.json()) as T;
  }

  const linkedTo = async (runId: string) =>
    (await db.select().from(fileLinks).where(eq(fileLinks.consumerRunId, runId))).map(
      ({ fileId }) => fileUri(fileId),
    );

  const listedOf = async (runId: string) =>
    (await read<{ data: { uri: string }[] }>(`/api/files?runId=${runId}`)).data
      .map(({ uri }) => uri)
      .sort();

  it("is recorded as it was sent, beside the parameters that bear its names", async () => {
    const properties = { message: TEXT, history: { type: "array", items: TEXT } };
    const agent = await seedAgent({ message: {}, properties });
    const input = { message: "a parameter", history: ["another"] };
    const run = await launched(agent, { message: { text: "  Read this.\n" }, input });
    const said = {
      message: { text: "  Read this.\n", files: [] },
      message_withheld: false,
      reported_history: null,
      input,
    };
    expect(run).toMatchObject(said);
    expect(await read<EnrichedRun>(`/api/runs/${run.id}`)).toMatchObject(said);
  });

  it("is none when it holds neither text nor file", async () => {
    const agent = await seedAgent({ message: { attachments: true } });
    for (const message of [undefined, {}, { text: " \n" }, { text: "", files: [] }]) {
      const run = await launched(agent, { message });
      expect(run).toMatchObject({ message: null, message_withheld: false });
    }
  });

  it("may be files alone, each recorded under the address of the stored file it is", async () => {
    const agent = await seedAgent({ message: { required: true, attachments: true } });
    const stored = await storedFile();
    const run = await launched(agent, { message: { files: [await upload(), stored] } });
    expect(run.message).toEqual({
      text: "",
      files: [
        {
          uri: expect.stringMatching(/^appfile:\/\/file_/),
          name: "notes.txt",
          mime_type: "text/plain",
          size: 8,
        },
        { uri: stored, name: "report.txt", mime_type: "text/plain", size: 10 },
      ],
    });
    const uris = run.message!.files.map(({ uri }) => uri);
    expect(run.file_counts).toEqual({ input: 2, output: 0 });
    expect(await listedOf(run.id)).toEqual(uris.toSorted());
    const content = await app.request(`/api/files/${parseFileUri(uris[0]!)}/content`, {
      headers: authHeaders(ctx),
    });
    expect(await content.text()).toBe("My notes");

    // One it was sent from elsewhere is kept for as long as the run is.
    expect(await linkedTo(run.id)).toEqual([stored]);
    await waitForRunPipelineSettled();
    const deleted = await app.request(`/api/files/${parseFileUri(stored)}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(await deleted.json()).toMatchObject({ status: 409, code: "file_in_use" });
  });

  it("gives the run the files of its list alone, whatever its text and their names say", async () => {
    const agent = await seedAgent({ message: { attachments: true } });
    const named = await storedFile("named.txt");
    const attached = await storedFile("attached.txt");
    await db
      .update(files)
      .set({ name: await storedFile("other.txt") })
      .where(eq(files.id, parseFileUri(attached)!));
    const run = await launched(agent, { message: { text: named, files: [attached] } });
    expect(run.message!.text).toBe(named);
    expect(run.file_counts.input).toBe(1);
    expect(await listedOf(run.id)).toEqual([attached]);
    expect(await linkedTo(run.id)).toEqual([attached]);
  });

  it("is in nothing that modules, webhooks among them, are told of its run", async () => {
    const told: RunStatusChangeParams[] = [];
    const spy = {
      manifest: { id: "run-spy", name: "Spy", version: "1.0.0" },
      async init() {},
      events: { onRunStatusChange: (params: RunStatusChangeParams) => void told.push(params) },
    };
    await withModules([...getDiscoveredModules(), spy], async () => {
      const agent = await seedAgent({ message: { attachments: true }, properties: { note: TEXT } });
      const message = { text: "Secret words", files: [await upload("secret.txt")] };
      const { id } = await launched(agent, { message, input: { note: "Secret note" } });
      await runEnded(id);
      await waitForRunPipelineSettled();
    });
    expect(told.map(({ status }) => status)).toEqual(["started", "success"]);
    expect(JSON.stringify(told)).not.toMatch(/secret/i);
  });

  it("fills no file field, even the only one", async () => {
    const agent = await seedAgent({
      message: { attachments: true },
      properties: { document: FILE },
    });
    const run = await launched(agent, { message: { text: "Read", files: [await upload()] } });
    expect(run.input).toBeNull();
    expect(run.message!.files).toHaveLength(1);
  });

  describe("is refused", () => {
    /** The refusal of a launch that made no run and stored no file, whose upload may be sent again. */
    async function refusal(agent: string, body: Record<string, unknown>): Promise<Problem> {
      const res = await launch(agent, body);
      const problem = (await res.json()) as Problem;
      expect(await db.$count(runs)).toBe(0);
      expect(await db.$count(files)).toBe(0);
      for (const staged of await db.select().from(uploads)) expect(staged.consumedAt).toBeNull();
      return problem;
    }

    it("by an agent that takes none, which names the parameters it is launched by", async () => {
      const properties = { folder: TEXT, tone: TEXT };
      const agent = await seedAgent({ properties }, "parameters");
      await db
        .update(spacePackages)
        .set({ inputSettings: { values: { tone: "warm" }, locked: ["tone"] } })
        .where(eq(spacePackages.packageId, agent));
      expect(await refusal(agent, { message: { text: "Hello" } })).toMatchObject({
        status: 400,
        code: "agent_takes_no_message",
        param: "message",
        detail: `Agent '${agent}' takes no message. It is launched by its parameters, sent in \`input\` as a JSON object: \`folder\`.`,
      });
      const bare = await seedAgent({}, "bare");
      expect(await refusal(bare, { message: { files: [await upload()] } })).toMatchObject({
        code: "agent_takes_no_message",
        detail: `Agent '${bare}' takes no message. It has no parameter to send either: launch it with \`{}\` as \`input\`.`,
      });
    });

    it("for its files, by an agent that takes a text only", async () => {
      const agent = await seedAgent({ message: {}, properties: { topic: TEXT, document: FILE } });
      const message = { text: "Read", files: [await upload()] };
      expect(await refusal(agent, { message })).toMatchObject({
        status: 400,
        code: "agent_takes_no_attachment",
        param: "message.files",
        detail: `Agent '${agent}' takes a text only, without files. The files it takes are sent in \`input\`: \`document\`.`,
      });
    });

    it("when it is missing or blank, by an agent that needs one", async () => {
      const agent = await seedAgent({ message: { required: true } });
      for (const message of [undefined, {}, { text: "  " }]) {
        expect(await refusal(agent, { message })).toMatchObject({
          status: 400,
          code: "message_required",
          param: "message",
          detail: `Agent '${agent}' needs a message to start.`,
        });
      }
    });

    it("over 256 KiB of text, counted in UTF-8", async () => {
      const agent = await seedAgent({ message: {} });
      const longest = "é".repeat(AGENT_MESSAGE_MAX_BYTES / 2);
      expect(await refusal(agent, { message: { text: `${longest}e` } })).toMatchObject({
        status: 400,
        code: "message_too_large",
        param: "message",
      });
      expect((await launched(agent, { message: { text: longest } })).message!.text).toBe(longest);
    });

    it("when a parameter the agent requires is locked with no value in the space", async () => {
      const properties = { customer: TEXT, period: TEXT };
      const required = ["customer", "period"];
      const agent = await seedAgent({ message: {}, properties, required });
      const lock = (locked: string[]) =>
        db
          .update(spacePackages)
          .set({ inputSettings: { values: {}, locked } })
          .where(eq(spacePackages.packageId, agent));
      const message = { text: "Hello" };
      await lock(["customer"]);
      expect(await refusal(agent, { message, input: { period: "May" } })).toMatchObject({
        status: 400,
        code: "agent_requires_parameters",
        param: "input",
        detail: `Agent '${agent}' cannot start on a message alone. It requires \`customer\`, locked with no value in this space.`,
      });
      // One the caller may send is refused as any parameter is, with a message or without.
      await lock([]);
      for (const body of [{ message }, {}]) {
        expect(await refusal(agent, body)).toMatchObject({
          code: "validation_failed",
          errors: [{ field: "input.customer" }, { field: "input.period" }],
        });
      }
    });

    it("for a file sent by its content, by a URL or under a member it has not", async () => {
      const agent = await seedAgent({ message: { attachments: true } });
      for (const uri of ["data:text/plain;base64,SGk=", "https://example.com/notes.txt"]) {
        expect(await refusal(agent, { message: { files: [uri] } })).toMatchObject({
          status: 400,
          code: "validation_failed",
          errors: [{ field: "message.files[0]" }],
        });
      }
      expect(await refusal(agent, { message: { text: "Hi", file: "x" } })).toMatchObject({
        status: 400,
        code: "validation_failed",
      });
    });
  });

  it("takes no file its sender may not read: a colleague's upload is a missing one", async () => {
    const agent = await seedAgent({ message: { attachments: true } });
    const run = await launched(agent, { message: { files: [await upload()] } });
    await waitForRunPipelineSettled();
    const { uri } = run.message!.files[0]!;
    // Reads every run of the space.
    const colleague = await memberContext(ctx, "member", "admin");
    const missing = fileUri(`file_${crypto.randomUUID()}`);
    for (const [body, named] of [
      [{ message: { files: [uri] } }, uri],
      [{ rerun_from: run.id }, uri],
      [{ message: { files: [missing] } }, missing],
    ] as const) {
      const refused = await postJson(colleague, `/api/agents/${agent}/run`, body);
      const detail = `File '${parseFileUri(named)}' not found`;
      expect(await refused.json()).toMatchObject({ status: 404, code: "not_found", detail });
    }
    expect(await db.$count(runs)).toBe(1);
  });

  describe("shares the limits of the run's files with its file fields", () => {
    const DOCUMENTS = { documents: { type: "array", items: FILE } };
    const workspaces = async () => {
      await processStorageDeletionJobs();
      return (await Array.fromAsync(listObjects(RUN_WORKSPACE_BUCKET))).map(({ key }) => key);
    };

    it("refused over their number or their size, before anything is written", async () => {
      const agent = await seedAgent({ message: { attachments: true }, properties: DOCUMENTS });
      const body = {
        message: { files: [await upload("a.txt", "1234"), await upload("b.txt", "1234")] },
        input: { documents: [await upload("c.txt", "1234")] },
      };
      const before = await workspaces();
      for (const [variable, limit, code] of [
        ["RUN_MAX_FILES", "2", "file_count_exceeded"],
        ["WORKSPACE_MAX_FILES_BYTES", "11", "payload_too_large"],
      ] as const) {
        const refused = await withEnv({ [variable]: limit }, async () => launch(agent, body));
        expect(await refused.json(), variable).toMatchObject({ status: 413, code });
      }
      expect(await workspaces()).toEqual(before);
      expect(await db.$count(runs)).toBe(0);
      const run = await withEnv({ RUN_MAX_FILES: "3", WORKSPACE_MAX_FILES_BYTES: "12" }, () =>
        launched(agent, body),
      );
      expect(run.file_counts.input).toBe(3);
    });

    it("counts the bytes of an upload taken into both the message and a field", async () => {
      const agent = await seedAgent({ message: { attachments: true }, properties: DOCUMENTS });
      const uri = await upload("same.txt", "1234");
      const body = { message: { files: [uri] }, input: { documents: [uri] } };
      const under = (limit: string) =>
        withEnv({ WORKSPACE_MAX_FILES_BYTES: limit }, async () => launch(agent, body));
      const before = await workspaces();
      const refused = await under("7");
      expect(await refused.json()).toMatchObject({ status: 413, code: "payload_too_large" });
      expect(await workspaces()).toEqual(before);
      expect(await db.$count(files)).toBe(0);
      expect(await db.$count(runs)).toBe(0);
      const run = await created<EnrichedRun>(await under("8"));
      expect(run.file_counts.input).toBe(2);
    });

    it("leaves none behind when one of them cannot be taken in", async () => {
      const agent = await seedAgent({ message: { attachments: true }, properties: DOCUMENTS });
      const input = { documents: [await upload("whole.txt")] };
      const message = { files: [await upload("cut.txt", "My no")] };
      await db.update(uploads).set({ size: 8 }).where(eq(uploads.name, "cut.txt"));
      const before = await workspaces();
      expect((await launch(agent, { message, input })).status).toBe(400);
      expect(await workspaces()).toEqual(before);
      expect(await db.$count(files)).toBe(0);
      expect(await db.$count(runs)).toBe(0);
    });

    it("leaves none behind when the launch is refused once they are all taken in", async () => {
      const agent = await seedAgent({ message: { attachments: true }, properties: DOCUMENTS });
      const message = { files: [await upload()] };
      const input = { documents: [await upload("whole.txt")] };
      await setDefaultModel(ctx.orgId, null);
      const before = await workspaces();
      const refused = await launch(agent, { message, input });
      expect(await refused.json()).toMatchObject({ status: 400, code: "model_not_configured" });
      expect(await workspaces()).toEqual(before);
      expect(await db.$count(files)).toBe(0);
      expect(await db.$count(runs)).toBe(0);
    });
  });

  describe("of a re-run", () => {
    const FOLDER = { folder: TEXT };

    it("is the one recorded, unless another is sent, in place of the message alone", async () => {
      const agent = await seedAgent({ message: { attachments: true }, properties: FOLDER });
      const { id, message } = await launched(agent, {
        message: { text: "First", files: [await upload()] },
        input: { folder: "inbox" },
      });
      await waitForRunPipelineSettled();
      const again = (body: Record<string, unknown>) => launched(agent, { rerun_from: id, ...body });
      const input = { folder: "inbox" };
      const same = await again({});
      expect(same).toMatchObject({ message, input, file_counts: { input: 1 } });
      expect(await linkedTo(same.id)).toEqual([message!.files[0]!.uri]);
      expect(await again({ message: { text: " " } })).toMatchObject({ message, input });
      const second = { text: "Second", files: [] };
      expect(await again({ message: { text: "Second" } })).toMatchObject({
        message: second,
        input,
        file_counts: { input: 0 },
      });
      const moved = { folder: "sent" };
      expect(await again({ input: moved })).toMatchObject({ message, input: moved });
    });

    it("comes with the history reported with the run, one size for both, whichever is sent", async () => {
      const agent = await seedAgent({ message: {} });
      const { id } = await launched(agent, { message: { text: "First" } });
      await waitForRunPipelineSettled();
      const said = "a".repeat(AGENT_MESSAGE_MAX_BYTES - 2 * REPORTED_MESSAGE_WEIGHT - 8);
      const reportedHistory: ReportedMessage[] = [
        { role: "user", content: said },
        { role: "assistant", content: "b" },
      ];
      await db.update(runs).set({ reportedHistory }).where(eq(runs.id, id));
      const tasks: string[] = [];
      scriptModel(async (body) => {
        tasks.push(taskOf(body));
        return "Done.";
      });
      for (const [body, text] of [
        [{}, "First"],
        [{ message: { text: "Second" } }, "Second"],
      ] as const) {
        const run = await launched(agent, { rerun_from: id, ...body });
        expect(run).toMatchObject({ message: { text }, reported_history: reportedHistory });
        await waitForRunPipelineSettled();
        expect(tasks.at(-1)).toContain(said);
      }
      const refused = await launch(agent, { rerun_from: id, message: { text: "The third" } });
      expect(await refused.json()).toMatchObject({
        status: 400,
        code: "message_too_large",
        param: "message",
      });
    });

    it("must be sent once the agent needs one the run does not have", async () => {
      const agent = await seedAgent({ message: {}, properties: FOLDER });
      const { id } = await launched(agent, { input: { folder: "inbox" } });
      await waitForRunPipelineSettled();
      await seedPublishedVersion(agent, "2.0.0", {
        manifest: {
          ...declaring({
            message: { required: true },
            properties: FOLDER,
          }),
          name: agent,
          version: "2.0.0",
          author: "tester",
        },
      });
      const refused = await launch(agent, { rerun_from: id });
      expect(await refused.json()).toMatchObject({ status: 400, code: "message_required" });
      expect(await launched(agent, { rerun_from: id, message: { text: "Now" } })).toMatchObject({
        message: { text: "Now" },
        input: { folder: "inbox" },
      });
    });
  });

  describe("of an inline run", () => {
    const inline = (declared: Declared, body: Record<string, unknown> = {}) => ({
      manifest: declaring(declared),
      prompt: "Answer the message.",
      ...body,
    });
    const TAKES = { message: { required: true, attachments: true } };

    it("is taken when its own manifest declares one, beside its prompt", async () => {
      const file = await upload();
      const run = await created<EnrichedRun>(
        await postJson(ctx, "/api/runs/inline", inline(TAKES, { message: { files: [file] } })),
      );
      expect(run).toMatchObject({
        message: { text: "", files: [{ name: "notes.txt" }] },
        message_withheld: false,
        input: null,
        file_counts: { input: 1 },
      });
      expect(await read(`/api/runs/${run.id}`)).toMatchObject({
        message: run.message,
        inline_prompt: "Answer the message.",
      });
      const [recorded] = await db.select().from(runs);
      expect(recorded).toMatchObject({ message: run.message, messageAuthored: true });
    });

    it("may name in its prompt a file it is given, not one that a text holds alone", async () => {
      const uri = await storedFile();
      const takes = { message: { attachments: true }, properties: { document: FILE, note: TEXT } };
      const by = (body: Record<string, unknown>) =>
        postJson(ctx, "/api/runs/inline", inline(takes, { prompt: `Summarize ${uri}.`, ...body }));
      for (const body of [{ message: { files: [uri] } }, { input: { document: uri } }]) {
        expect((await by(body)).status).toBe(201);
      }
      for (const body of [{ message: { text: uri } }, { input: { note: uri } }]) {
        expect(await (await by(body)).json()).toMatchObject({
          status: 400,
          errors: [{ field: "prompt", code: "file_uri_in_prompt" }],
        });
      }
    });

    it("is judged alike by its dry run, which reads no file", async () => {
      const file = await upload();
      const verdict = async (path: string, declared: Declared, message?: unknown) => {
        const res = await postJson(ctx, path, inline(declared, { message }));
        const { code, errors = [] } = (await res.json()) as Partial<Problem>;
        return { status: res.status, code: errors[0]?.code ?? code };
      };
      for (const [declared, message, code] of [
        [TAKES, undefined, "message_required"],
        [{}, { text: "Hi" }, "agent_takes_no_message"],
        [{ message: {} }, { files: [file] }, "agent_takes_no_attachment"],
        [TAKES, { text: "a".repeat(AGENT_MESSAGE_MAX_BYTES + 1) }, "message_too_large"],
      ] as const) {
        for (const path of ["/api/runs/inline", "/api/runs/inline/validate"]) {
          const refused = await verdict(path, declared, message);
          expect(refused, `${path} ${code}`).toEqual({ status: 400, code });
        }
      }
      const valid = await verdict("/api/runs/inline/validate", TAKES, { files: [file] });
      expect(valid).toEqual({ status: 200, code: undefined });
      expect(await db.$count(runs)).toBe(0);
      const [staged] = await db.select().from(uploads);
      expect(staged!.consumedAt).toBeNull();
    });
  });
});

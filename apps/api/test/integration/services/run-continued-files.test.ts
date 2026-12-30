// SPDX-License-Identifier: Apache-2.0

/**
 * The files a run that continues another is given again: every turn launched through a route, its
 * loop in this process, its requests read as the model receives them, its workspace read in the
 * sandbox it starts.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { fileLinks, files, runs } from "@appstrate/db/schema";
import { deleteFile as deleteStoredObject } from "@appstrate/db/storage";
import { fileUri } from "@appstrate/core/file-uri";
import type { Tool } from "@appstrate/mcp-transport";
import { createFileFromStream, cleanupExpiredFiles } from "../../../src/services/files.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { hostedRunReleased } from "../../../src/services/run-tracker.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { withEnv } from "../../helpers/env.ts";
import { useFakeSandboxBackend, type FakeSandbox } from "../../helpers/fake-sandbox.ts";
import { inlineAgentManifest } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
  taskOf,
} from "../../helpers/scripted-model.ts";
import {
  seedAgent,
  seedApiKey,
  seedEndUser,
  seedPublishedVersion,
  seedRun,
  seedUpload,
} from "../../helpers/seed.ts";
import type { CompletionAnswer } from "../../../../../e2e/helpers/completion-stream.ts";
import sandboxManifest from "../../../../../scripts/system-packages/integration-sandbox-1.0.2/manifest.json";

const app = getTestApp();

const SANDBOX = "@appstrate/sandbox";
const FROM_EARLIER = ", given back from an earlier run";
const IN_FIELD = ", given for `attachments`";
const WITH_MESSAGE = ", sent with the message";

const SANDBOX_DEFINITIONS = Object.fromEntries(
  sandboxManifest.source.server.tools.map(({ name, description, input_schema }) => [
    name,
    { description, inputSchema: input_schema as unknown as Tool["inputSchema"] },
  ]),
);

type Reply = CompletionAnswer | ((body: string) => CompletionAnswer | Promise<CompletionAnswer>);

const call = (name: string, args: Record<string, unknown>) => ({ name, arguments: args });
const publish = (name: string, content: string) => call("publish_file", { name, content });

describe("the files of a continued run", () => {
  let ctx: TestContext;
  let restoreSystemPackages: () => void;
  let sandbox: FakeSandbox;
  /** Without a sandbox; with one. */
  let reader: string;
  let worker: string;
  /** What the model answers next, over the runs of the test; then "Done.". */
  let replies: Reply[];
  let bodies: string[];

  scriptedRuns(() => {
    sandbox.close();
    restoreSystemPackages();
  });

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "turnfiles" });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    sandbox = useFakeSandboxBackend({
      definitions: { [SANDBOX]: SANDBOX_DEFINITIONS },
      tools: { [SANDBOX]: [{ name: "read" }] },
    });
    reader = await seedAssistant("reader", {});
    worker = await seedAssistant("worker", { [SANDBOX]: "^1.0.0" });
    replies = [];
    bodies = [];
    scriptModel(async (body) => {
      bodies.push(body);
      const reply = replies.shift() ?? "Done.";
      return typeof reply === "function" ? reply(body) : reply;
    });
  });

  async function seedAssistant(name: string, integrations: Record<string, string>) {
    const id = `@${ctx.org.slug}/${name}`;
    const file = { type: "string", format: "uri", contentMediaType: "text/plain" };
    await seedAgent({
      id,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: id,
        version: "1.0.0",
        type: "agent",
        timeout: 60,
        input: {
          schema: {
            type: "object",
            properties: {
              message: { type: "string" },
              attachment: file,
              attachments: { type: "array", items: file },
            },
          },
        },
        dependencies: { integrations },
        _meta: {
          "dev.appstrate/interaction": { message_field: "message", message: { attachments: true } },
        },
      },
    });
    await seedPublishedVersion(id, "1.0.0");
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
    return id;
  }

  const upload = (name: string, text: string, mime?: string) =>
    seedUpload(ctx, { name, text, mime });

  interface TurnOptions {
    previous?: string;
    agent?: string;
    files?: string[];
    /** Files sent with a message, beside those of the input. */
    attached?: string[];
    headers?: Record<string, string>;
  }

  const launch = (message: string, options: TurnOptions = {}) =>
    app.request(`/api/agents/${options.agent ?? reader}/run`, {
      method: "POST",
      headers: { ...(options.headers ?? authHeaders(ctx)), "Content-Type": "application/json" },
      body: JSON.stringify({
        input: { message, ...(options.files ? { attachments: options.files } : {}) },
        ...(options.attached ? { message: { files: options.attached } } : {}),
        ...(options.previous ? { previous_response_id: options.previous } : {}),
      }),
    });

  /** A run from its launch to its end: its id, and the message it gave the model. */
  async function turn(message: string, options: TurnOptions = {}) {
    // The fake's one workspace serves every sandbox: a new one starts empty.
    sandbox.workspace.clear();
    const first = bodies.length;
    const response = await launch(message, options);
    expect(response.status, await response.clone().text()).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const row = await runEnded(id);
    expect(row.error).toBeNull();
    await hostedRunReleased(id);
    return { id, task: taskOf(bodies[first]!) };
  }

  /** The lines of `## Files` that name a file. */
  const listed = (task: string) =>
    (/^## Files\n[\s\S]*?(?=\n\n## |$(?![\s\S]))/m.exec(task)?.[0] ?? "")
      .split("\n")
      .filter((line) => line.startsWith("- "));

  /** What the workspace of the last sandbox holds under `files/`. */
  const placed = () =>
    Object.fromEntries(
      [...sandbox.workspace]
        .filter(([path]) => path.startsWith("files/"))
        .map(([path, bytes]) => [path, new TextDecoder().decode(bytes)])
        .sort(),
    );

  const publishedBy = (runId: string) =>
    db
      .select({ id: files.id, name: files.name })
      .from(files)
      .where(and(eq(files.runId, runId), eq(files.purpose, "agent_output")))
      .orderBy(asc(files.createdAt));

  const linksOf = async (runId: string) =>
    (await db.select().from(fileLinks).where(eq(fileLinks.consumerRunId, runId)))
      .map(({ fileId }) => fileId)
      .sort();

  const inputIdsOf = async (runId: string) => {
    const [row] = await db.select({ input: runs.input }).from(runs).where(eq(runs.id, runId));
    const { attachments = [] } = row!.input as { attachments?: string[] };
    return attachments.map((uri) => uri.slice("appfile://".length));
  };

  describe("places", () => {
    it("gives an input back where it was, and what a turn published beside it, turn after turn", async () => {
      replies = [publish("June report.md", "12 invoices"), "Published."];
      const first = await turn("Count June.", {
        agent: worker,
        files: [await upload("june.csv", "a,b"), await upload("june.csv", "c,d")],
      });
      expect(placed()).toEqual({ "files/june.csv": "a,b", "files/june-2.csv": "c,d" });

      const second = await turn("And July?", {
        agent: worker,
        previous: first.id,
        files: [await upload("july.csv", "e,f")],
      });
      const all = {
        "files/july.csv": "e,f",
        "files/june.csv": "a,b",
        "files/june-2.csv": "c,d",
        "files/June_report.md": "12 invoices",
      };
      expect(placed()).toEqual(all);
      expect(listed(second.task)).toEqual([
        "- **july.csv** (text/plain, 3 B) → `./files/july.csv`" + IN_FIELD,
        "- **June report.md** (text/markdown, 11 B) → `./files/June_report.md`" + FROM_EARLIER,
        "- **june.csv** (text/plain, 3 B) → `./files/june.csv`" + FROM_EARLIER,
        "- **june.csv** (text/plain, 3 B) → `./files/june-2.csv`" + FROM_EARLIER,
      ]);

      await turn("Thanks.", { agent: worker, previous: second.id });
      expect(placed()).toEqual(all);
      // Under `outputs/` they would be published again.
      expect(await publishedBy(second.id)).toEqual([]);
      expect((await publishedBy(first.id)).map(({ name }) => name)).toEqual(["June report.md"]);
    });

    it("gives back the files of a message where they were, beside those of the input", async () => {
      replies = [publish("report.md", "v1"), "Published."];
      const [report] = await publishedBy((await turn("Write it.")).id);
      const first = await turn("Count June.", {
        agent: worker,
        files: [await upload("june.csv", "a,b")],
        attached: [await upload("june.csv", "c,d"), fileUri(report!.id)],
      });
      const all = { "files/june.csv": "a,b", "files/june-2.csv": "c,d", "files/report.md": "v1" };
      expect(placed()).toEqual(all);
      const lines = [
        "- **june.csv** (text/plain, 3 B) → `./files/june.csv`",
        "- **june.csv** (text/plain, 3 B) → `./files/june-2.csv`",
        "- **report.md** (text/markdown, 2 B) → `./files/report.md`",
      ];
      const [filled, ...sent] = lines;
      expect(listed(first.task)).toEqual([
        filled + IN_FIELD,
        ...sent.map((line) => line + WITH_MESSAGE),
      ]);

      const second = await turn("And July?", { agent: worker, previous: first.id });
      expect(placed()).toEqual(all);
      expect(listed(second.task).sort()).toEqual(lines.map((line) => line + FROM_EARLIER).sort());
      expect(await linksOf(second.id)).toContain(report!.id);
      expect(await linksOf(second.id)).toHaveLength(3);

      await turn("Thanks.", { agent: worker, previous: second.id });
      expect(placed()).toEqual(all);
    });

    it("keeps the most recent file of a name, this turn's own first", async () => {
      replies = [publish("report.md", "v1"), publish("report.md", "v2"), "Published."];
      const first = await turn("Write it.", {
        agent: worker,
        files: [await upload("report.md", "draft"), await upload("notes.txt", "old notes")],
      });
      const second = await turn("Go on.", {
        agent: worker,
        previous: first.id,
        files: [await upload("notes.txt", "new notes")],
      });
      expect(placed()).toEqual({ "files/report.md": "v2", "files/notes.txt": "new notes" });
      expect(listed(second.task)).toHaveLength(2);

      await turn("Again.", {
        agent: worker,
        previous: second.id,
        files: [await upload("report.md", "mine")],
      });
      expect(placed()).toEqual({ "files/report.md": "mine", "files/notes.txt": "new notes" });
    });

    it("gives an inline run the files of the inline runs it continues", async () => {
      const inline = async (prompt: string, more: Record<string, unknown>) => {
        const at = bodies.length;
        const response = await app.request("/api/runs/inline", {
          method: "POST",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify({ manifest: inlineAgentManifest(), prompt, ...more }),
        });
        expect(response.status, await response.clone().text()).toBe(201);
        const { id } = (await response.json()) as { id: string };
        expect((await runEnded(id)).error).toBeNull();
        await hostedRunReleased(id);
        return { id, task: taskOf(bodies[at]!) };
      };
      replies = [publish("facts.md", "12 invoices"), "Published."];
      const { id: source } = await turn("Count June.");
      const [facts] = await publishedBy(source);
      replies = [publish("summary.md", "12"), "Summed up."];
      const first = await inline("Sum it up.", { context_files: [fileUri(facts!.id)] });
      // A prompt may name a file the run is given back, as one of its own.
      const [summary] = await publishedBy(first.id);
      const prompt = `Put ${fileUri(summary!.id)} in French.`;
      const second = await inline(prompt, { previous_response_id: first.id });
      expect(listed(second.task)).toEqual([
        "- **summary.md** (text/markdown, 2 B) → `appstrate://run-input/summary.md`" + FROM_EARLIER,
        "- **facts.md** (text/markdown, 11 B) → `appstrate://run-input/facts.md`" + FROM_EARLIER,
      ]);
      expect(second.task).toEndWith(prompt);
    });

    it("publishes once a file edited where it was given back", async () => {
      replies = [publish("report.md", "v1"), "Published."];
      const first = await turn("Write it.", { agent: worker });
      const edit = () => {
        expect(placed()).toEqual({ "files/report.md": "v1" });
        sandbox.workspace.set("files/report.md", new TextEncoder().encode("v2"));
        return call("publish_file", { path: "files/report.md" });
      };
      // The sandbox starts beside the loop: a call waits for the files it is given.
      replies = [call("read", { path: "files/report.md" }), edit, "Edited."];
      const second = await turn("Add July.", { agent: worker, previous: first.id });
      expect((await publishedBy(second.id)).map(({ name }) => name)).toEqual(["report.md"]);

      await turn("Thanks.", { agent: worker, previous: second.id });
      expect(placed()).toEqual({ "files/report.md": "v2" });
    });

    it("gives two runs that continue the same turn at once the same files", async () => {
      replies = [publish("report.md", "v1"), "Published."];
      const first = await turn("Write it.", { files: [await upload("facts.txt", "12")] });
      const forks = await Promise.all(
        ["In French.", "In German."].map(async (message) => {
          const response = await launch(message, { previous: first.id });
          expect(response.status).toBe(201);
          return ((await response.json()) as { id: string }).id;
        }),
      );
      for (const id of forks) expect((await runEnded(id)).status).toBe("success");
      const [one, two] = bodies.slice(-2).map((body) => listed(taskOf(body)));
      expect(one).toHaveLength(2);
      expect(two).toEqual(one!);
      expect(await linksOf(forks[0]!)).toEqual(await linksOf(forks[1]!));
    });
  });

  describe("without a sandbox", () => {
    it("reads them as its input files, a published one too", async () => {
      replies = [publish("report.md", "12 invoices in June"), "Published."];
      const first = await turn("Count June.", { files: [await upload("facts.txt", "Paid: 12.")] });
      replies = [
        call("read_resource", { uri: "appstrate://run-input/facts.txt" }),
        call("read_resource", { uri: "appstrate://run-input/report.md" }),
      ];
      const second = await turn("And July?", { previous: first.id });
      expect(listed(second.task)).toEqual([
        "- **report.md** (text/markdown, 19 B) → `appstrate://run-input/report.md`" + FROM_EARLIER,
        "- **facts.txt** (text/plain, 9 B) → `appstrate://run-input/facts.txt`" + FROM_EARLIER,
      ]);
      expect(bodies.at(-2)).toContain("Paid: 12.");
      expect(bodies.at(-1)).toContain("12 invoices in June");
      expect(second.task).not.toContain("workspace");
    });

    it("sends the same tools and system prompt with files and without", async () => {
      const opening = (body: string) => {
        const { messages, tools } = JSON.parse(body) as { messages: unknown[]; tools: unknown };
        return JSON.stringify([messages[0], tools]);
      };
      for (const agent of [reader, worker]) {
        const from = bodies.length;
        const bare = await turn("Hello.", { agent });
        replies = [publish("report.md", "v1"), "Published."];
        const brings = await turn("Read this.", {
          agent,
          previous: bare.id,
          files: [await upload("facts.txt", "12")],
        });
        await turn("Go on.", { agent, previous: brings.id });
        expect(new Set(bodies.slice(from).map(opening)).size).toBe(1);
      }
    });

    it("says that a large result of an earlier turn is gone, and to call its tool again", async () => {
      const link = (body: string) => /appstrate:\/\/tool-output\/[^\s"'\\`)]+/.exec(body)![0];
      replies = [
        call("read_resource", { uri: "appstrate://run-input/log.txt" }),
        (body) => `Kept at ${link(body)}`,
      ];
      const first = await turn("Read the log.", {
        files: [await upload("log.txt", "June: 12 invoices.\n".repeat(20_000))],
      });
      replies = [(body) => call("read_resource", { uri: link(body) })];
      await turn("Read it again.", { previous: first.id });
      const { messages } = JSON.parse(bodies.at(-1)!) as { messages: Array<{ content: unknown }> };
      expect(JSON.stringify(messages.at(-1)!.content)).toContain(
        "only calling its tool again gives a new link",
      );
    });
  });

  describe("access", () => {
    const refused = (name: string) => `- **${name}**: not accessible to whoever launched this run`;

    it("judges each file against the member who launches the new turn, over the whole chain", async () => {
      replies = [publish("report.md", "v1"), "Published."];
      const first = await turn("Write it.", {
        agent: worker,
        files: [await upload("private.txt", "mine alone")],
      });
      // Supervises every run of the space: reads what they published, no colleague's upload.
      const colleague = await memberContext(ctx, "member", "admin");
      const second = await turn("Go on.", {
        agent: worker,
        previous: first.id,
        headers: authHeaders(colleague),
      });
      expect(placed()).toEqual({ "files/report.md": "v1" });
      expect(listed(second.task)).toEqual([
        "- **report.md** (text/markdown, 2 B) → `./files/report.md`" + FROM_EARLIER,
        refused("private.txt"),
      ]);
      expect(second.task).not.toContain("mine alone");
      expect(await linksOf(second.id)).toEqual((await publishedBy(first.id)).map(({ id }) => id));

      // Its author gets it back, two turns later.
      await turn("Thanks.", { agent: worker, previous: second.id });
      expect(placed()).toEqual({ "files/report.md": "v1", "files/private.txt": "mine alone" });
    });

    it("gives no older file in place of one it refuses", async () => {
      replies = [publish("report.md", "public"), "Published."];
      const first = await turn("Write it.", { agent: worker });
      const second = await turn("Take mine.", {
        agent: worker,
        previous: first.id,
        files: [await upload("report.md", "private")],
      });
      const colleague = await memberContext(ctx, "member", "admin");
      const third = await turn("Go on.", {
        agent: worker,
        previous: second.id,
        headers: authHeaders(colleague),
      });
      expect(placed()).toEqual({});
      expect(listed(third.task)).toEqual([refused("report.md")]);
    });

    it("judges an end user as itself, through a key that may read files", async () => {
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const endUser = await seedEndUser(scope);
      const as = async (scopes: string[]) => {
        const key = await seedApiKey({ ...scope, createdBy: ctx.user.id, scopes });
        return {
          Authorization: `Bearer ${key.rawKey}`,
          "X-Space-Id": ctx.defaultSpaceId,
          "Appstrate-User": endUser.id,
        };
      };
      const reads = await as(["agents:run", "runs:read", "files:read"]);
      replies = [publish("report.md", "v1"), "Published."];
      const first = await turn("Write it.", { headers: reads });
      // A file of the member's own, the end user's run having consumed it all the same.
      const owned = await seedRun({
        packageId: reader,
        ...scope,
        userId: ctx.user.id,
        status: "success",
      });
      const { row: file } = await createFileFromStream(
        scope,
        owned.id,
        { userId: ctx.user.id, endUserId: null },
        null,
        { name: "internal.txt", mime: "text/plain", body: new Blob(["internal"]).stream() },
      );
      await db.insert(fileLinks).values({
        fileId: file.id,
        consumerRunId: first.id,
        orgId: ctx.orgId,
      });
      await db
        .update(runs)
        .set({ input: { message: "Write it.", attachments: [fileUri(file.id)] } })
        .where(eq(runs.id, first.id));

      const second = await turn("Go on.", { previous: first.id, headers: reads });
      expect(listed(second.task)).toEqual([
        "- **report.md** (text/markdown, 2 B) → `appstrate://run-input/report.md`" + FROM_EARLIER,
        refused("internal.txt"),
      ]);
      const runsOnly = await as(["agents:run", "runs:read"]);
      const third = await turn("Go on.", { previous: first.id, headers: runsOnly });
      expect(listed(third.task)).toEqual([refused("report.md"), refused("internal.txt")]);
      expect(await linksOf(third.id)).toEqual([]);
    });

    it("gives back no file a turn only wrote the address of", async () => {
      replies = [publish("report.md", "v1"), "Published."];
      const { id } = await turn("Write it.");
      const [report] = await publishedBy(id);
      const first = await turn(fileUri(report!.id));
      const second = await turn("Go on.", { previous: first.id });
      expect(second.task).not.toContain("## Files");
      expect(await linksOf(second.id)).toEqual([]);
    });
  });

  describe("files that are gone", () => {
    const gone = (name: string) => `- **${name}**: no longer available`;
    const drop = async (id: string) => {
      const response = await app.request(`/api/files/${id}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
      expect(response.status, await response.text()).toBe(204);
    };

    it("names those deleted since, and moves no other", async () => {
      replies = [publish("report.md", "v1"), publish("summary.md", "short"), "Published."];
      const first = await turn("Write it.", {
        agent: worker,
        files: [await upload("june.csv", "a,b"), await upload("june.csv", "c,d")],
      });
      await drop((await inputIdsOf(first.id))[0]!);
      await drop((await publishedBy(first.id))[0]!.id);
      const second = await turn("Go on.", { agent: worker, previous: first.id });
      expect(placed()).toEqual({ "files/june-2.csv": "c,d", "files/summary.md": "short" });
      expect(listed(second.task).slice(2)).toEqual([gone("report.md"), gone("june.csv")]);
    });

    it("gives back a file past its expiry until it is swept, then keeps it", async () => {
      replies = [publish("report.md", "v1"), publish("summary.md", "short"), "Published."];
      const first = await turn("Write it.");
      const [report, summary] = await publishedBy(first.id);
      const expire = (id: string) =>
        db
          .update(files)
          .set({ expiresAt: new Date(Date.now() - 1000) })
          .where(eq(files.id, id));
      await expire(report!.id);
      await cleanupExpiredFiles();
      await expire(summary!.id);
      const second = await turn("Go on.", { previous: first.id });
      expect(listed(second.task)).toEqual([
        "- **summary.md** (text/markdown, 5 B) → `appstrate://run-input/summary.md`" + FROM_EARLIER,
        gone("report.md"),
      ]);
      // The run needs it now.
      await cleanupExpiredFiles();
      expect((await publishedBy(first.id)).map(({ name }) => name)).toEqual(["summary.md"]);
    });

    it("launches without a file whose content is lost, or that was given in the request", async () => {
      const inline = `data:text/plain;name=inline.txt;base64,${btoa("inline")}`;
      replies = [publish("report.md", "v1"), "Published."];
      const first = await turn("Write it.", { files: [inline] });
      const [stored] = await db.select().from(files).where(eq(files.runId, first.id));
      const [bucket, ...path] = stored!.storageKey.split("/");
      await deleteStoredObject(bucket!, path.join("/"));
      const second = await turn("Go on.", { previous: first.id });
      expect(listed(second.task)).toEqual([gone("report.md"), gone("inline.txt")]);
    });
  });

  describe("limits", () => {
    const over = (name: string) => `- **${name}**: over the limit of files for one run`;

    it("takes this turn's files first, then the most recent that fit", async () => {
      replies = [publish("report.md", "v1"), "Published."];
      const first = await turn("Write it.", { files: [await upload("old.txt", "old")] });
      await withEnv({ RUN_MAX_FILES: "2" }, async () => {
        const second = await turn("Go on.", {
          previous: first.id,
          files: [await upload("new.txt", "new")],
        });
        expect(listed(second.task).slice(1)).toEqual([
          "- **report.md** (text/markdown, 2 B) → `appstrate://run-input/report.md`" + FROM_EARLIER,
          over("old.txt"),
        ]);
      });
      // Eight bytes: this turn's file and the two of the first turn fit, the larger one does not.
      replies = [publish("big.md", "x".repeat(8)), "Published."];
      const larger = await turn("Write more.", { previous: first.id });
      await withEnv({ WORKSPACE_MAX_FILES_BYTES: "8" }, async () => {
        const next = await turn("Go on.", {
          previous: larger.id,
          files: [await upload("new.txt", "new")],
        });
        expect(listed(next.task).slice(1)).toEqual([
          "- **report.md** (text/markdown, 2 B) → `appstrate://run-input/report.md`" + FROM_EARLIER,
          "- **old.txt** (text/plain, 3 B) → `appstrate://run-input/old.txt`" + FROM_EARLIER,
          over("big.md"),
        ]);
      });
    });
  });

  describe("what else reads them", () => {
    it("protects them, and presents none as an input of the new run", async () => {
      replies = [publish("report.md", "v1"), "Published."];
      const first = await turn("Write it.", { files: [await upload("facts.txt", "12")] });
      const second = await turn("Go on.", { previous: first.id });
      const given = [
        ...(await inputIdsOf(first.id)),
        ...(await publishedBy(first.id)).map(({ id }) => id),
      ].sort();
      expect(await linksOf(second.id)).toEqual(given);
      for (const id of given) {
        const refusal = await app.request(`/api/files/${id}`, {
          method: "DELETE",
          headers: authHeaders(ctx),
        });
        expect(await refusal.json()).toMatchObject({ status: 409, code: "file_in_use" });
      }
      const read = async (path: string) => {
        const response = await app.request(path, { headers: authHeaders(ctx) });
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await read(`/api/runs/${second.id}`)).toMatchObject({
        input: { message: "Go on." },
        file_counts: { input: 0, output: 0 },
      });
      expect(await read(`/api/files?runId=${second.id}`)).toMatchObject({ data: [] });
      const { data } = (await read(`/api/files?runId=${first.id}`)) as { data: { id: string }[] };
      expect(data.map(({ id }) => id).sort()).toEqual(given);
    });

    it("comes through the Responses API too", async () => {
      replies = [publish("report.md", "v1"), "Published."];
      const first = await turn("Write it.");
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["agents:run", "runs:read", "files:read"],
      });
      const response = await app.request("/api/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${key.rawKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: reader, input: "Go on.", previous_response_id: first.id }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(listed(taskOf(bodies.at(-1)!))).toEqual([
        "- **report.md** (text/markdown, 2 B) → `appstrate://run-input/report.md`" + FROM_EARLIER,
      ]);
    });
  });

  it("says of a new workspace what it no longer holds, and nothing of files without any", async () => {
    const first = await turn("Hello.", { agent: worker });
    expect(first.task).not.toContain("new workspace");
    const second = await turn("Go on.", { agent: worker, previous: first.id });
    expect(second.task).toContain("This run has a new workspace");
    expect(second.task).not.toContain("## Files");
    const bare = await turn("Hello.");
    const next = await turn("Go on.", { previous: bare.id });
    expect(next.task).not.toContain("workspace");
    expect(next.task).not.toContain("## Files");
  });
});

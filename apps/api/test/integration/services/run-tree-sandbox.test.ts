// SPDX-License-Identifier: Apache-2.0

/**
 * The runs of a tree in one sandbox (#2742): every run goes from its launch to its finalize in this
 * process, against a scripted model that answers by who is asking and a fake sandbox backend, whose
 * one workspace holds the files of every sandbox it starts.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { connectionCalls, files, runs, spacePackages } from "@appstrate/db/schema";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { fileUri } from "@appstrate/core/file-uri";
import type { Tool } from "@appstrate/mcp-transport";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../../src/services/run-launcher/run-transport.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { createFileFromStream } from "../../../src/services/files.ts";
import { cancelRun } from "../../../src/services/run-cancel.ts";
import { hostedRunTreeScope } from "../../../src/services/run-tree.ts";
import {
  hostedRunReleased,
  registerHostedRun,
  trackRun,
  untrackRun,
} from "../../../src/services/run-tracker.ts";
import { uploadPackageFiles } from "../../../src/services/package-items/storage.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { parseSignedToken } from "../../../src/lib/run-token.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { withEnv } from "../../helpers/env.ts";
import {
  useFakeSandboxBackend,
  type FakeSandbox,
  type FakeSandboxOptions,
} from "../../helpers/fake-sandbox.ts";
import {
  seedConnectionTestIntegration,
  seedIntegrationConnection,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  seedAgent,
  seedOrgModel,
  seedOrgModelProviderKey,
  seedPackage,
  seedPublishedVersion,
  seedRun,
} from "../../helpers/seed.ts";
import sandboxManifest from "../../../../../scripts/system-packages/integration-sandbox-1.0.2/manifest.json";

const app = getTestApp();

const PLATFORM = "@appstrate/platform";
const SANDBOX = "@appstrate/sandbox";

/** The definitions the sandbox's server lists: the ones its manifest announces to the model. */
const SANDBOX_DEFINITIONS = Object.fromEntries(
  sandboxManifest.source.server.tools.map(({ name, description, input_schema }) => [
    name,
    { description, inputSchema: input_schema as unknown as Tool["inputSchema"] },
  ]),
);

/** A turn of a run's model: an answer, or calls of the tools whose names end so. */
type Reply =
  | { text: string }
  | { calls: Array<{ tool: string; args: Record<string, unknown> }> }
  | { hang: true }
  | { refused: true };
/** A run's script: its turns in order, each given the request's body; then it answers "Done.". */
type Script = Array<Reply | ((body: string) => Reply | Promise<Reply>)>;

const call = (tool: string, args: Record<string, unknown>): Reply => ({ calls: [{ tool, args }] });

function completion(
  reply: Exclude<Reply, { hang: true } | { refused: true }>,
  declared: string[],
): Response {
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}),
    })}\n\n`;
  const body =
    "text" in reply
      ? chunk({ role: "assistant", content: reply.text }, null) + chunk({}, "stop")
      : chunk(
          {
            role: "assistant",
            tool_calls: reply.calls.map(({ tool, args }, index) => ({
              index,
              id: `call_${crypto.randomUUID().slice(0, 8)}`,
              type: "function",
              function: {
                name: declared.find((name) => name.endsWith(tool)) ?? tool,
                arguments: JSON.stringify(args),
              },
            })),
          },
          null,
        ) + chunk({}, "tool_calls");
  return new Response(`${body}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("a run tree and its sandboxes", () => {
  let ctx: TestContext;
  let restoreSystemPackages: () => void;
  let appTransport: ReturnType<typeof setInProcessRunTransport>;
  let sandbox: FakeSandbox;
  /** Every request body each run's model received, by the run's prompt. */
  let asked: Map<string, string[]>;

  const text = (path: string) => {
    const bytes = sandbox.workspace.get(path);
    return bytes && new TextDecoder().decode(bytes);
  };

  /** The sandbox's `read` and `write`, over the fake's workspace. */
  function startSandboxes(options: FakeSandboxOptions = {}) {
    const answer = (content: string) => ({ content: [{ type: "text" as const, text: content }] });
    sandbox = useFakeSandboxBackend({
      definitions: { [SANDBOX]: SANDBOX_DEFINITIONS },
      ...options,
      tools: {
        [SANDBOX]: [
          { name: "read", call: async ({ path }) => answer(text(String(path)) ?? "no such file") },
          {
            name: "write",
            call: async ({ path, content }) => {
              sandbox.workspace.set(String(path), new TextEncoder().encode(String(content)));
              return answer("written");
            },
          },
        ],
        ...options.tools,
      },
    });
  }

  beforeEach(async () => {
    await truncateAll();
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "treesandbox" });
    const key = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      apiShape: "openai-completions",
      baseUrl: "https://api.anthropic.test",
      providerId: "openai-compatible",
    });
    const model = await seedOrgModel({
      orgId: ctx.orgId,
      configId: key.configId!,
      label: "Scripted",
      modelId: "m",
      enabled: true,
    });
    await setDefaultModel(ctx.orgId, model.id);
    startSandboxes();
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(appTransport);
    sandbox.close();
    restoreSystemPackages();
  });

  /** Scripts each run by its prompt, an ancestor before its descendants: its transcript names theirs. */
  function serve(scripts: Record<string, Script>) {
    asked = new Map(Object.keys(scripts).map((prompt) => [prompt, []]));
    const { provider } = inProcessRunTransport();
    appTransport = setInProcessRunTransport({
      provider,
      platform: async (request) => {
        const body = await request.text();
        const { tools = [] } = JSON.parse(body) as { tools?: { function: { name: string } }[] };
        const prompt = Object.keys(scripts).find((candidate) => body.includes(candidate));
        if (!prompt) throw new Error(`no script answers ${body}`);
        asked.get(prompt)!.push(body);
        const next = scripts[prompt]!.shift() ?? { text: "Done." };
        const reply = typeof next === "function" ? await next(body) : next;
        if ("hang" in reply) {
          return new Promise<Response>((_, reject) =>
            request.signal.addEventListener("abort", () => reject(request.signal.reason), {
              once: true,
            }),
          );
        }
        if ("refused" in reply) {
          return Response.json({ error: { message: "Bad request" } }, { status: 400 });
        }
        return completion(
          reply,
          tools.map((tool) => tool.function.name),
        );
      },
    });
  }

  /** An inline manifest: the sandbox's tools and `start_run`, unless `tools` says otherwise. */
  const manifest = (
    name: string,
    tools: Record<string, string[]> = {
      [SANDBOX]: ["read", "write"],
      [PLATFORM]: ["start_run", "log"],
    },
    timeout = 30,
  ) => ({
    display_name: name,
    timeout,
    dependencies: {
      integrations: Object.fromEntries(Object.keys(tools).map((id) => [id, "^1.0.0"])),
    },
    integrations_configuration: Object.fromEntries(
      Object.entries(tools).map(([id, selected]) => [id, { tools: selected }]),
    ),
  });

  const startChild = (prompt: string, extra: Record<string, unknown> = {}): Reply =>
    call("start_run", { kind: "inline", manifest: manifest("Child"), prompt, ...extra });

  async function launchRoot(prompt: string, declared: Record<string, unknown> = manifest("Root")) {
    const response = await app.request("/api/runs/inline", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        manifest: {
          name: "@inline/root",
          version: "0.0.0",
          type: "agent",
          schema_version: "0.2",
          ...declared,
        },
        prompt,
      }),
    });
    const launched = (await response.json()) as { id: string };
    expect({ status: response.status, launched }).toMatchObject({ status: 201 });
    return launched.id;
  }

  async function until<T>(what: string, read: () => Promise<T | undefined> | T | undefined) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(20);
    }
  }

  /** The terminal row of a run, once its loop released what it held: its sandbox stops after it. */
  const ended = async (runId: string) => {
    const row = await until(`the end of ${runId}`, async () => {
      const [found] = await db.select().from(runs).where(eq(runs.id, runId));
      return found && TERMINAL_RUN_STATUSES.has(found.status) ? found : undefined;
    });
    await hostedRunReleased(runId);
    return row;
  };

  const childrenOf = (runId: string) =>
    db.select().from(runs).where(eq(runs.originRunId, runId)).orderBy(asc(runs.startedAt));

  /** The published files of a run, by name. */
  const publishedBy = async (runId: string) =>
    (
      await db
        .select({ name: files.name })
        .from(files)
        .where(and(eq(files.runId, runId), eq(files.purpose, "agent_output")))
        .orderBy(asc(files.name))
    ).map((file) => file.name);

  /** The run each call of a sandbox was made by: its owner's carry no run token. */
  const callersOf = (tool: string) =>
    sandbox.callers
      .filter((made) => made.name.endsWith(tool))
      .map((made) => ({
        sandboxId: made.sandboxId,
        runId: made.runToken === null ? made.sandboxId : parseSignedToken(made.runToken),
      }));

  it("a child works in its parent's sandbox, neither starting nor stopping one, and its calls are its own", async () => {
    serve({
      "Root task.": [
        call("write", { path: "brief.md", content: "Count the invoices." }),
        startChild("Child task."),
        call("read", { path: "answer.md" }),
      ],
      "Child task.": [
        call("read", { path: "brief.md" }),
        call("write", { path: "answer.md", content: "42 invoices" }),
        { text: "The answer is in answer.md." },
      ],
    });
    const rootId = await launchRoot("Root task.");
    const root = await ended(rootId);
    const [child] = await childrenOf(rootId);
    expect([root.status, child!.status]).toEqual(["success", "success"]);
    expect(sandbox.starts.map((start) => start.id)).toEqual([rootId]);
    expect(sandbox.stops).toEqual([rootId]);
    // Each read what the other wrote.
    expect(asked.get("Child task.")![1]).toContain("Count the invoices.");
    expect(asked.get("Root task.")![3]).toContain("42 invoices");
    expect(callersOf("read")).toEqual([
      { sandboxId: rootId, runId: child!.id },
      { sandboxId: rootId, runId: rootId },
    ]);
    // It is recorded the machine it ran on.
    expect(child!.runSize).toBe(root.runSize);
    expect(child!.sandboxEgress).toBe(root.sandboxEgress);
    // And told whose workspace it is in; its parent is not.
    const [childAsked] = asked.get("Child task.")!;
    expect(childAsked).toContain("the workspace of the run that launched you");
    expect(childAsked).toContain("nothing locks a file");
    expect(asked.get("Root task.")![0]).not.toContain("the workspace of the run that launched you");
  });

  it("`separate` gives a child its own sandbox, and what it launches shares that one", async () => {
    serve({
      "Root task.": [startChild("Child task.", { workspace: "separate" })],
      "Child task.": [startChild("Grandchild task.")],
      "Grandchild task.": [call("read", { path: "brief.md" })],
    });
    const rootId = await launchRoot("Root task.");
    expect((await ended(rootId)).status).toBe("success");
    const [child] = await childrenOf(rootId);
    const [grandchild] = await childrenOf(child!.id);
    expect([child!.status, grandchild!.status]).toEqual(["success", "success"]);
    expect(sandbox.starts.map((start) => start.id)).toEqual([rootId, child!.id]);
    await ended(child!.id);
    expect(sandbox.stops.toSorted()).toEqual([rootId, child!.id].toSorted());
    expect(callersOf("read")).toEqual([{ sandboxId: child!.id, runId: grandchild!.id }]);
    expect(asked.get("Child task.")![0]).not.toContain("the workspace of the run that launched");
  });

  it("a shared grandchild uses the root's sandbox, through a child that has none of its own too", async () => {
    serve({
      "Root task.": [
        startChild("Child task.", {
          manifest: manifest("Bare", { [PLATFORM]: ["start_run"] }),
        }),
      ],
      // Named: an inline grandchild holds no more than its parent, which has no sandbox tool.
      "Child task.": [
        call("start_run", { kind: "agent", scope: `@${ctx.org.slug}`, name: "reader" }),
      ],
      "Grandchild task.": [call("read", { path: "brief.md" })],
    });
    const reader = `@${ctx.org.slug}/reader`;
    await seedNamedAgent(reader, "Grandchild task.", { [SANDBOX]: ["read"] });
    // Its own size is not applied, so not recorded: the root's sandbox is the machine it ran on.
    await db.update(spacePackages).set({ runSize: "s" }).where(eq(spacePackages.packageId, reader));
    // A backend that sizes its sandboxes: the prompts then name the machine.
    const root = await withEnv({ SANDBOX_ADAPTER: "docker" }, async () =>
      ended(await launchRoot("Root task.")),
    );
    const rootId = root.id;
    expect(root.status).toBe("success");
    expect(root.runSize).not.toBe("s");
    const [child] = await childrenOf(rootId);
    const [grandchild] = await childrenOf(child!.id);
    expect(grandchild).toMatchObject({ status: "success", runSize: root.runSize });
    expect(sandbox.starts.map((start) => start.id)).toEqual([rootId]);
    expect(callersOf("read")).toEqual([{ sandboxId: rootId, runId: grandchild!.id }]);
    expect(child!.sandboxEgress).toBeNull();
    // It is told that machine too.
    const machineOf = (prompt: string) =>
      /\d+ MiB RAM and \d+ vCPU/.exec(asked.get(prompt)![0]!)?.[0];
    expect(machineOf("Root task.")).toBeDefined();
    expect(machineOf("Grandchild task.")).toBe(machineOf("Root task."));
  });

  /** An active published agent of the space, its prompt `prompt`, selecting `tools`. */
  async function seedNamedAgent(
    id: string,
    prompt: string,
    tools: Record<string, string[]>,
    input?: Record<string, unknown>,
  ) {
    const draftManifest = {
      name: id,
      version: "1.0.0",
      type: "agent",
      schema_version: "0.2",
      ...manifest("Named", tools),
      ...(input ? { input } : {}),
    };
    await seedAgent({
      id,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest,
      draftContent: prompt,
    });
    await seedPublishedVersion(id, "1.0.0", { manifest: draftManifest, content: prompt });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
  }

  describe("a child that cannot share", () => {
    const NOTES = "@acme/notes";

    /** The refusal the root's model read as the result of its first call, and that no run exists. */
    async function refused(rootId: string): Promise<string> {
      expect((await ended(rootId)).status).toBe("success");
      expect(await childrenOf(rootId)).toEqual([]);
      return asked.get("Root task.")![1]!;
    }

    it("is refused when its parent has no sandbox, and starts one with `separate`", async () => {
      const reader = `@${ctx.org.slug}/reader`;
      await seedNamedAgent(reader, "Child task.", { [SANDBOX]: ["read"] });
      const named = { kind: "agent", scope: `@${ctx.org.slug}`, name: "reader" };
      const bare = manifest("Root", { [PLATFORM]: ["start_run"] });
      serve({ "Root task.": [call("start_run", named)], "Child task.": [] });
      const refusal = await refused(await launchRoot("Root task.", bare));
      expect(refusal).toContain("run_tree_no_sandbox_to_share");
      expect(refusal).toContain(SANDBOX);
      expect(refusal).toContain("separate");

      setInProcessRunTransport(appTransport);
      serve({
        "Root task.": [call("start_run", { ...named, workspace: "separate" })],
        "Child task.": [],
      });
      const rootId = await launchRoot("Root task.", bare);
      expect((await ended(rootId)).status).toBe("success");
      const [child] = await childrenOf(rootId);
      await ended(child!.id);
      expect(sandbox.starts.map((start) => start.id)).toEqual([child!.id]);
      expect(sandbox.stops).toEqual([child!.id]);
    });

    it("is refused an integration that does not run there, or runs there bound to another connection", async () => {
      await seedConnectionTestIntegration(ctx, NOTES);
      const mine = await seedIntegrationConnection(ctx, NOTES);
      const other = await seedIntegrationConnection(ctx, NOTES);
      const reader = `@${ctx.org.slug}/reader`;
      await seedNamedAgent(reader, "Child task.", { [NOTES]: ["search"] });
      const named = (connection: string) =>
        call("start_run", {
          kind: "agent",
          scope: `@${ctx.org.slug}`,
          name: "reader",
          connection_overrides: { [NOTES]: [connection] },
        });
      serve({ "Root task.": [named(mine)], "Child task.": [] });
      const absent = await refused(await launchRoot("Root task."));
      expect(absent).toContain("run_tree_sandbox_mismatch");
      expect(absent).toContain(`${NOTES}': it is not running there`);

      // The root runs it on `mine`: the same agent shares it on `mine`, not on `other`.
      const withNotes = manifest("Root", { [NOTES]: ["search"], [PLATFORM]: ["start_run"] });
      const launchBound = async (connection: string) => {
        setInProcessRunTransport(appTransport);
        serve({ "Root task.": [named(connection)], "Child task.": [] });
        const response = await app.request("/api/runs/inline", {
          method: "POST",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify({
            manifest: {
              name: "@inline/root",
              version: "0.0.0",
              type: "agent",
              schema_version: "0.2",
              ...withNotes,
            },
            prompt: "Root task.",
            connection_overrides: { [NOTES]: [mine] },
          }),
        });
        expect(response.status).toBe(201);
        return ((await response.json()) as { id: string }).id;
      };
      const elsewhere = await refused(await launchBound(other));
      expect(elsewhere).toContain("run_tree_sandbox_mismatch");
      expect(elsewhere).toContain("other connections");

      const starts = sandbox.starts.length;
      const rootId = await launchBound(mine);
      expect((await ended(rootId)).status).toBe("success");
      expect((await childrenOf(rootId))[0]!.status).toBe("success");
      expect(sandbox.starts).toHaveLength(starts + 1);
    });
  });

  it("journals a sharer's call on that run, and none on a run its token does not prove", async () => {
    const NOTES = "@acme/notes";
    await seedConnectionTestIntegration(ctx, NOTES);
    const connection = await seedIntegrationConnection(ctx, NOTES);
    const tools = { [NOTES]: ["search"], [PLATFORM]: ["start_run", "log"] };
    sandbox.close();
    startSandboxes({ tools: { [NOTES]: [{ name: "search" }] } });

    const journal = (token: string) =>
      app.request("/internal/integration-calls", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          calls: [
            {
              call_id: crypto.randomUUID(),
              integration_id: NOTES,
              connection_id: connection,
              method: "GET",
              host: "api.example.com",
              outcome: "200",
              duration_ms: 12,
              called_at: new Date().toISOString(),
            },
          ],
        }),
      });
    const answers: number[] = [];
    serve({
      "Root task.": [startChild("Child task.", { manifest: manifest("Child", tools) })],
      "Child task.": [
        call("search", { q: "invoices" }),
        async () => {
          // What the sidecar does with the token the child's call carried.
          const token = sandbox.callers.find((made) => made.name.endsWith("search"))!.runToken!;
          const childId = parseSignedToken(token)!;
          const [child] = await db.select().from(runs).where(eq(runs.id, childId));
          answers.push((await journal(token)).status);
          // Its parent's id under its own signature proves nothing.
          answers.push((await journal(token.replace(childId, child!.originRunId!))).status);
          return { text: "Done." };
        },
      ],
    });
    const rootId = await launchRoot("Root task.", manifest("Root", tools));
    expect((await ended(rootId)).status).toBe("success");
    const [child] = await childrenOf(rootId);
    expect(answers).toEqual([204, 401]);
    const rows = await db.select().from(connectionCalls);
    expect(rows.map((row) => row.runId)).toEqual([child!.id]);
  });

  describe("files", () => {
    /** A deliverable of an earlier run of `userId`. */
    async function seedFile(name: string, content: string, userId = ctx.user.id) {
      const producer = `@${ctx.org.slug}/producer-${crypto.randomUUID().slice(0, 8)}`;
      await seedAgent({ id: producer, orgId: ctx.orgId, createdBy: ctx.user.id });
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const run = await seedRun({
        ...scope,
        packageId: producer,
        status: "success",
        userId,
      });
      const { row } = await createFileFromStream(scope, run.id, { userId, endUserId: null }, null, {
        name,
        mime: "text/plain",
        body: new Blob([content]).stream(),
      });
      return row.id;
    }

    it("places each child's under its own directory, where its prompt says", async () => {
      const [first, second] = [
        await seedFile("data.txt", "first"),
        await seedFile("data.txt", "second"),
      ];
      const reader = `@${ctx.org.slug}/reader`;
      await seedNamedAgent(
        reader,
        "Named task.",
        { [SANDBOX]: ["read"] },
        {
          schema: {
            type: "object",
            properties: {
              document: { type: "string", format: "uri", contentMediaType: "text/plain" },
            },
          },
        },
      );
      // Each reads its file at the path its prompt gives.
      const readPlaced = (body: string) =>
        call("read", { path: /\.runs\/run_[\w-]+\/files\/data\.txt/.exec(body)![0] });
      serve({
        "Root task.": [
          {
            calls: [
              {
                tool: "start_run",
                args: {
                  kind: "inline",
                  manifest: manifest("Child"),
                  prompt: "Inline task.",
                  context_files: [fileUri(first)],
                },
              },
              {
                tool: "start_run",
                args: {
                  kind: "agent",
                  scope: `@${ctx.org.slug}`,
                  name: "reader",
                  input: { document: fileUri(second) },
                },
              },
            ],
          },
        ],
        "Inline task.": [readPlaced],
        "Named task.": [readPlaced],
      });
      const rootId = await launchRoot("Root task.");
      expect((await ended(rootId)).status).toBe("success");
      const children = await childrenOf(rootId);
      expect(children.map((child) => child.status)).toEqual(["success", "success"]);
      const inline = children.find((child) => child.packageId !== reader)!;
      const named = children.find((child) => child.packageId === reader)!;
      expect(text(`.runs/${inline.id}/files/data.txt`)).toBe("first");
      expect(text(`.runs/${named.id}/files/data.txt`)).toBe("second");
      expect(sandbox.workspace.has("files/data.txt")).toBe(false);
      expect(asked.get("Inline task.")![0]).toContain(`./.runs/${inline.id}/files/data.txt`);
      expect(asked.get("Inline task.")![1]).toContain("first");
      expect(asked.get("Named task.")![0]).toContain(`./.runs/${named.id}/files/data.txt`);
      expect(asked.get("Named task.")![1]).toContain("second");
    });

    it("places nothing for a sharer that has no workspace of its own", async () => {
      const NOTES = "@acme/notes";
      await seedConnectionTestIntegration(ctx, NOTES);
      const connection = await seedIntegrationConnection(ctx, NOTES);
      const file = await seedFile("data.txt", "first");
      sandbox.close();
      startSandboxes({ tools: { [NOTES]: [{ name: "search" }] } });
      const rootManifest = manifest("Root", {
        [SANDBOX]: ["read", "write"],
        [NOTES]: ["search"],
        [PLATFORM]: ["start_run"],
      });
      serve({
        "Root task.": [
          startChild("Child task.", {
            manifest: manifest("Child", { [NOTES]: ["search"] }),
            context_files: [fileUri(file)],
          }),
        ],
        "Child task.": [call("search", { q: "invoices" })],
      });
      const rootId = await launchRoot("Root task.", rootManifest);
      expect((await ended(rootId)).status).toBe("success");
      const [child] = await childrenOf(rootId);
      expect(child!.status).toBe("success");
      expect(callersOf("search")).toEqual([{ sandboxId: rootId, runId: child!.id }]);
      expect(child!.resolvedConnections![NOTES]![0]!.connectionId).toBe(connection);
      expect([...sandbox.workspace.keys()].filter((path) => path.startsWith(".runs/"))).toEqual([]);
      expect(asked.get("Child task.")![0]).not.toContain(".runs/");
    });

    it("places a sharer's large result under its own directory", async () => {
      const big = "x".repeat(40_000);
      sandbox.workspace.set("big.txt", new TextEncoder().encode(big));
      serve({
        "Root task.": [startChild("Child task."), call("read", { path: "big.txt" })],
        "Child task.": [call("read", { path: "big.txt" })],
      });
      const rootId = await launchRoot("Root task.");
      expect((await ended(rootId)).status).toBe("success");
      const [child] = await childrenOf(rootId);
      const written = [...sandbox.workspace.keys()].filter((path) => path.includes("resources/"));
      const own = `.runs/${child!.id}/resources/`;
      expect(written).toEqual([expect.stringMatching(/^\.runs\//), expect.any(String)]);
      expect(written[0]).toStartWith(own);
      expect(written[1]).toStartWith("resources/");
      expect(written.map((path) => text(path))).toEqual([big, big]);
      expect(asked.get("Child task.")![1]).toContain(own);
    });

    it("refuses one the parent's actor may not read, launching nothing", async () => {
      const stranger = await createTestContext({ orgSlug: "stranger" });
      const theirs = await seedFile("secret.txt", "secret", stranger.user.id);
      const [mine] = await db.select().from(files).where(eq(files.id, theirs));
      // The organization's owner reads every run's output: a colleague's upload stays private.
      await db.update(files).set({ purpose: "user_upload" }).where(eq(files.id, mine!.id));
      serve({
        "Root task.": [startChild("Child task.", { context_files: [fileUri(theirs)] })],
        "Child task.": [],
      });
      const rootId = await launchRoot("Root task.");
      await ended(rootId);
      expect(asked.get("Root task.")![1]).toContain(`File '${theirs}' not found`);
      expect(await childrenOf(rootId)).toEqual([]);
    });

    it("sweeps `outputs/` once, at the owner's end, without what a sharer published itself", async () => {
      serve({
        "Root task.": [startChild("Child task.")],
        "Child task.": [
          {
            calls: [
              { tool: "write", args: { path: "outputs/published.md", content: "# Published" } },
              { tool: "write", args: { path: "outputs/left.md", content: "# Left" } },
            ],
          },
          call("publish_file", { path: "outputs/published.md" }),
        ],
      });
      const rootId = await launchRoot("Root task.");
      expect((await ended(rootId)).status).toBe("success");
      const [child] = await childrenOf(rootId);
      expect(child!.status).toBe("success");
      expect(await publishedBy(child!.id)).toEqual(["published.md"]);
      expect(await publishedBy(rootId)).toEqual(["left.md"]);
    });
  });

  describe("the end of the owner", () => {
    /**
     * A run sharing `rootId`'s sandbox without a row in its tree, as a launch racing the root's end
     * leaves one: its loop lasts until it is aborted, then as long as `lastly`.
     */
    async function racingSharer(rootId: string, lastly: () => Promise<void>) {
      const { id } = await seedRun({
        packageId: `@${ctx.org.slug}/racing`,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "running",
      });
      const { signal } = trackRun(id);
      const release = registerHostedRun(id);
      const leave = await hostedRunTreeScope(rootId).sandbox!.join(id);
      signal.addEventListener("abort", () => {
        void lastly().finally(() => {
          untrackRun(id);
          release();
          leave!();
        });
      });
      return id;
    }

    it("succeeding: sweeps `outputs/` once a sharer launched meanwhile has ended", async () => {
      await seedAgent({
        id: `@${ctx.org.slug}/racing`,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      let sharer: string | undefined;
      const rootId = Promise.withResolvers<string>();
      serve({
        "Root task.": [
          call("write", { path: "outputs/own.md", content: "# Own" }),
          async () => {
            sharer = await racingSharer(await rootId.promise, async () => {
              await Bun.sleep(200);
              sandbox.workspace.set("outputs/late.md", new TextEncoder().encode("# Late"));
            });
            return { text: "Done." };
          },
        ],
      });
      rootId.resolve(await launchRoot("Root task."));
      expect((await ended(await rootId.promise)).status).toBe("success");
      expect((await ended(sharer!)).status).toBe("cancelled");
      expect(await publishedBy(await rootId.promise)).toEqual(["late.md", "own.md"]);
    });

    it("cancelled: the sandbox stops once the last sharer, however slow, has ended", async () => {
      await seedAgent({
        id: `@${ctx.org.slug}/racing`,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      const order: string[] = [];
      sandbox.close();
      startSandboxes({ onStop: async (id) => void order.push(`stopped ${id}`) });
      serve({
        "Root task.": [call("read", { path: "brief.md" }), { hang: true }],
      });
      const rootId = await launchRoot("Root task.");
      await until("the root's second turn", () => asked.get("Root task.")![1]);
      const sharer = await racingSharer(rootId, async () => {
        await Bun.sleep(500);
        order.push("sharer ended");
      });
      await cancelRun(rootId, "Cancelled by user");
      expect((await ended(rootId)).status).toBe("cancelled");
      await ended(sharer);
      // The sharer's cancel asks the backend to stop a sandbox under its own id: it has none.
      await waitForRunPipelineSettled();
      expect(order.filter((event) => event !== `stopped ${sharer}`)).toEqual([
        "sharer ended",
        `stopped ${rootId}`,
      ]);
    });

    /** At each stop asked of the backend: its id, and the status of every other run of its tree. */
    function statusesAtStop() {
      const seen: Array<{ id: string; statuses: string[] }> = [];
      sandbox.close();
      startSandboxes({
        onStop: async (id) => {
          const rows = await db.select().from(runs).where(eq(runs.rootRunId, id));
          seen.push({ id, statuses: rows.map((row) => row.status).sort() });
        },
      });
      return seen;
    }

    /** A child and its own child, both still working in the sandbox when the owner ends. */
    const living = (): Record<string, Script> => ({
      "Root task.": [startChild("Child task.", { wait: false }), { hang: true }],
      "Child task.": [startChild("Grandchild task.", { wait: false }), { hang: true }],
      "Grandchild task.": [call("read", { path: "brief.md" }), { hang: true }],
    });

    const untilAsked = (prompt: string, turn = 1) =>
      until(`turn ${turn} of ${prompt}`, () => asked.get(prompt)![turn - 1]);

    /** The sandbox started, and serves them: an owner cut before that stops it at once. */
    const untilSharing = () => untilAsked("Grandchild task.", 2);

    async function expectSharersCancelled(
      rootId: string,
      seen: Array<{ id: string; statuses: string[] }>,
    ) {
      const [child] = await childrenOf(rootId);
      const [grandchild] = await childrenOf(child!.id);
      for (const sharer of [child!, grandchild!]) {
        expect(sharer.status).toBe("cancelled");
        expect(sharer.error).toContain("Cancelled");
        expect(sharer.error).not.toContain("stopped answering");
      }
      // Both had ended when their sandbox stopped, once. A sharer cancelled from two sides may be
      // asked to stop under its own id too: it started none, so that stops nothing.
      expect(seen.filter(({ id }) => id === rootId)).toEqual([
        { id: rootId, statuses: ["cancelled", "cancelled"] },
      ]);
      expect(sandbox.starts.map((start) => start.id)).toEqual([rootId]);
    }

    it("cancelled: its sharers end `cancelled` before the sandbox stops", async () => {
      const seen = statusesAtStop();
      serve(living());
      const rootId = await launchRoot("Root task.");
      await untilSharing();
      expect(await cancelRun(rootId, "Cancelled by user")).toBe(true);
      expect((await ended(rootId)).status).toBe("cancelled");
      await waitForRunPipelineSettled();
      await expectSharersCancelled(rootId, seen);
    });

    it("failed: its sharers end `cancelled` before the sandbox stops", async () => {
      const seen = statusesAtStop();
      serve({
        ...living(),
        "Root task.": [
          startChild("Child task.", { wait: false }),
          async () => {
            await untilSharing();
            return { refused: true };
          },
        ],
      });
      const rootId = await launchRoot("Root task.");
      expect((await ended(rootId)).status).toBe("failed");
      await waitForRunPipelineSettled();
      await expectSharersCancelled(rootId, seen);
    });

    it("a child cancelled alone leaves the sandbox to its owner", async () => {
      serve({
        "Root task.": [
          startChild("Child task."),
          call("write", { path: "after.md", content: "still here" }),
        ],
        "Child task.": [{ hang: true }],
      });
      const rootId = await launchRoot("Root task.");
      await untilAsked("Child task.");
      const [child] = await childrenOf(rootId);
      expect(await cancelRun(child!.id, "Cancelled by user")).toBe(true);
      expect((await ended(rootId)).status).toBe("success");
      expect((await ended(child!.id)).status).toBe("cancelled");
      expect(text("after.md")).toBe("still here");
      expect(sandbox.stops.filter((id) => id === rootId)).toHaveLength(1);
      expect(sandbox.starts).toHaveLength(1);
    });
  });

  describe("an inline child whose manifest names no dependency", () => {
    const NOTES = "@acme/notes";
    const bare = (extra: Record<string, unknown> = {}) =>
      startChild("Child task.", { manifest: { display_name: "Child", ...extra } });

    /** The tools a run's model was given, without their integration's prefix. */
    const toolsOf = (prompt: string) =>
      (JSON.parse(asked.get(prompt)![0]!) as { tools: { function: { name: string } }[] }).tools
        .map((tool) => tool.function.name.split("__").at(-1)!)
        .toSorted();

    async function runTree(child: Reply, root: Record<string, unknown>, script: Script = []) {
      serve({ "Root task.": [child], "Child task.": script });
      const rootId = await launchRoot("Root task.", root);
      expect((await ended(rootId)).status).toBe("success");
      const [row] = await childrenOf(rootId);
      return { rootId, child: await ended(row!.id) };
    }

    it("holds what its parent holds but `start_run`, and its text answer is its result", async () => {
      await seedConnectionTestIntegration(ctx, NOTES);
      const connection = await seedIntegrationConnection(ctx, NOTES);
      // Declared by the parent with nothing to bind: the parent starts without it, so does its child.
      await seedConnectionTestIntegration(ctx, "@acme/unbound");
      sandbox.close();
      startSandboxes({ tools: { [NOTES]: [{ name: "search" }] } });
      const root = manifest("Root", {
        [SANDBOX]: ["read"],
        [NOTES]: ["search"],
        "@acme/unbound": ["search"],
        [PLATFORM]: ["start_run", "cancel_run", "log"],
      });
      const { rootId, child } = await runTree(bare(), root, [
        call("search", { q: "invoices" }),
        { text: "Three invoices." },
      ]);
      expect(child.status).toBe("success");
      expect(callersOf("search")).toEqual([{ sandboxId: rootId, runId: child.id }]);
      expect(child.resolvedConnections![NOTES]!.map((c) => c.connectionId)).toEqual([connection]);
      expect(toolsOf("Root task.")).toEqual(
        [...toolsOf("Child task."), "cancel_run", "start_run"].toSorted(),
      );
      expect(toolsOf("Child task.")).toEqual(
        expect.arrayContaining(["log", "publish_file", "read", "read_resource", "search"]),
      );
      expect(toolsOf("Child task.")).not.toContain("output");
      // It answered in text and was asked for nothing more.
      expect(asked.get("Child task.")).toHaveLength(2);
      expect(asked.get("Root task.")![1]).toContain("Three invoices.");
    });

    it("holds the tools its parent took by default", async () => {
      const root = manifest("Root", { [SANDBOX]: [], [PLATFORM]: ["start_run"] });
      delete (root.integrations_configuration as Record<string, unknown>)[SANDBOX];
      const { child } = await runTree(bare(), root);
      expect(child.status).toBe("success");
      expect(toolsOf("Child task.")).toEqual(
        expect.arrayContaining(["bash", "edit", "find", "grep", "ls", "read", "write"]),
      );
    });

    it("runs the working copies its parent runs", async () => {
      const [agent, skill] = [`@${ctx.org.slug}/drafter`, `@${ctx.org.slug}/rules`];
      const body = (wording: string) => `---\nname: rules\ndescription: ${wording}\n---\nBe brief.`;
      const skillManifest = { name: skill, version: "1.0.0", type: "skill", schema_version: "0.2" };
      await seedPackage({
        id: skill,
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        type: "skill",
        draftManifest: skillManifest,
        draftContent: body("Working copy."),
      });
      const bytes = (content: string) => new TextEncoder().encode(content);
      await uploadPackageFiles("skills", ctx.orgId, skill, {
        "manifest.json": bytes(JSON.stringify(skillManifest)),
        "SKILL.md": bytes(body("Working copy.")),
      });
      await seedPublishedVersion(skill, "1.0.0", {
        manifest: skillManifest,
        content: body("Published copy."),
      });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, skill);
      await seedConnectionTestIntegration(ctx, NOTES);
      await seedIntegrationConnection(ctx, NOTES);
      const root = manifest("Named", { [NOTES]: ["search"], [PLATFORM]: ["start_run"] });
      const draftManifest = {
        name: agent,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.2",
        ...root,
        dependencies: { ...root.dependencies, skills: { [skill]: "^1.0.0" } },
      };
      await seedAgent({
        id: agent,
        orgId: ctx.orgId,
        homeSpaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        draftManifest,
        draftContent: "Root task.",
      });
      await seedPublishedVersion(agent, "1.0.0", {
        manifest: draftManifest,
        content: "Root task.",
      });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, agent);

      for (const [overrides, wording, source] of [
        [{}, "Published copy.", "version"],
        [{ [skill]: "draft", [NOTES]: "draft" }, "Working copy.", "draft"],
      ] as const) {
        serve({ "Root task.": [bare()], "Child task.": [] });
        const response = await app.request(`/api/agents/${agent}/run`, {
          method: "POST",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify({ dependency_overrides: overrides }),
        });
        const launched = (await response.json()) as { id: string };
        expect({ status: response.status, launched }).toMatchObject({ status: 201 });
        const rootId = launched.id;
        await ended(rootId);
        const [child] = await childrenOf(rootId);
        expect((await ended(child!.id)).status).toBe("success");
        expect(asked.get("Child task.")![0]).toContain(wording);
        expect(child!.resolvedIntegrationVersions![NOTES]!.source).toBe(source);
        await waitForRunPipelineSettled();
        setInProcessRunTransport(appTransport);
      }
    });

    it("runs in a sandbox of its own with `separate`", async () => {
      const separate = startChild("Child task.", {
        manifest: { display_name: "Child" },
        workspace: "separate",
      });
      const { rootId, child } = await runTree(separate, manifest("Root"), [
        call("read", { path: "brief.md" }),
      ]);
      expect(sandbox.starts.map((start) => start.id)).toEqual([rootId, child.id]);
      expect(callersOf("read")).toEqual([{ sandboxId: child.id, runId: child.id }]);
    });

    it("launches runs once it selects `start_run`, the rest still its parent's", async () => {
      const selecting = bare({
        integrations_configuration: { [PLATFORM]: { tools: ["start_run"] } },
      });
      await runTree(selecting, manifest("Root"));
      expect(toolsOf("Child task.")).toEqual(
        expect.arrayContaining(["start_run", "read", "write"]),
      );
      expect(toolsOf("Child task.")).not.toContain("log");
    });

    it("holds what it names, and that only, once it names any", async () => {
      await runTree(
        startChild("Child task.", { manifest: manifest("Child", { [PLATFORM]: ["log"] }) }),
        manifest("Root"),
      );
      expect(toolsOf("Child task.")).toEqual(["log", "publish_file", "read_resource"]);
    });
  });
});

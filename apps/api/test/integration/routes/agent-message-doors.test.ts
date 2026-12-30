// SPDX-License-Identifier: Apache-2.0

/**
 * What is said to an agent, by each door that launches a run: the same words, on the row of the run
 * and before its model, whoever sends them. The platform is the real one; only the models are scripted.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, desc, eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { defaultModel } from "../../../src/services/org-models.ts";
import type { CompletionAnswer } from "../../../../../e2e/helpers/completion-stream.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, type TestContext } from "../../helpers/auth.ts";
import {
  chatOf,
  fileMessage,
  lastUserText,
  seedChat,
  toolNames,
  useChatScript,
  type ModelRequest,
} from "../../helpers/chat.ts";
import { db } from "../../helpers/db.ts";
import { mcpAuthHeaders, mcpRpc } from "../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { runEnded } from "../../helpers/scripted-model.ts";
import { seedUpload } from "../../helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

/** Words that read as parameters, and whose blanks count. */
const TEXT = ' {"topic":"Mars"}\n\nEt en « juin » ?\n';
const FILE = { name: "notes.txt", text: "My notes" };
const RECORDED = {
  uri: expect.stringMatching(/^appfile:\/\/file_/),
  name: "notes.txt",
  mime_type: "text/plain",
  size: 8,
};

type Call = { name: string; arguments: Record<string, unknown> };

describe("the message of a run", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let chatId: string;
  let agent: string;
  let named: { scope: string; name: string };
  let read: ModelRequest[];
  let uninstall: () => void;
  const script = useChatScript();

  beforeEach(async () => {
    let modelId: string;
    ({ ctx, chat, id: chatId, modelId } = await seedChat());
    uninstall = await installRuntimeBoundSystemPackages();
    await defaultModel.setDefault(ctx.orgId, modelId);
    agent = await seedServedAgent(ctx, "reader", {
      display_name: "Reader",
      message: { required: true, attachments: true },
    });
    named = { scope: `@${ctx.org.slug}`, name: "reader" };
    read = [];
    play();
  });
  afterEach(() => uninstall());

  /** The assistant, or a run that launches others, makes `call` first; the agent says it is done. */
  function play(call?: (request: ModelRequest) => Call) {
    script((request): CompletionAnswer => {
      const launches = toolNames(request).some((name) => name.endsWith("start_run"));
      if (!launches) read.push(request);
      if (!launches || !call || request.messages.at(-1)!.role === "tool") return "Done.";
      return call(request) as CompletionAnswer;
    });
  }
  async function post(path: string, body: object, headers = {}) {
    const response = await app.request(path, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.ok, text).toBe(true);
    return JSON.parse(text) as { id: string };
  }
  const withFile = async () => ({ text: TEXT, files: [await seedUpload(ctx, FILE)] });
  const manifest = {
    display_name: "Reader",
    _meta: { "dev.appstrate/interaction": { message: { attachments: true } } },
  };
  /** `start_run` of an MCP client, on the endpoint of the space. */
  async function startByMcp(args: Record<string, unknown>) {
    const { envelope } = await mcpRpc(app)(mcpAuthHeaders(ctx), {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start_run", arguments: args },
    });
    expect(envelope.result?.isError, JSON.stringify(envelope)).not.toBe(true);
  }

  const DOORS: Record<string, () => Promise<unknown>> = {
    "the launch route": async () => post(`/api/agents/${agent}/run`, { message: await withFile() }),
    "an inline run": async () =>
      post("/api/runs/inline", {
        manifest: {
          ...manifest,
          name: "@inline/reader",
          version: "0.0.0",
          type: "agent",
          schema_version: "0.3",
        },
        prompt: "Read.",
        message: await withFile(),
      }),
    "an MCP client": async () => startByMcp({ kind: "agent", ...named, message: await withFile() }),
    "an MCP client, inline": async () =>
      startByMcp({ kind: "inline", manifest, prompt: "Read.", message: await withFile() }),
    "the assistant": async () => {
      play((request) => ({
        name: "appstrate_platform__start_run",
        arguments: {
          kind: "agent",
          ...named,
          space_id: ctx.defaultSpaceId,
          answer_to: "you",
          message: { text: TEXT, files: /appfile:\/\/[\w-]+/.exec(lastUserText(request)) },
        },
      }));
      const { message } = await fileMessage(ctx, "Fais-lui lire.", FILE);
      await chat.open(chatId, { message });
    },
    "the assistant going on with the person's words": async () => {
      play(() => ({
        name: "appstrate_platform__start_run",
        arguments: {
          kind: "agent",
          ...named,
          space_id: ctx.defaultSpaceId,
          answer_to: "you",
          message: { text: "Lis." },
        },
      }));
      await chat.say(chatId, "Fais-lui lire.");
      play(() => ({
        name: "appstrate_platform__continue_run",
        arguments: { agent: "reader", answer_to: "you" },
      }));
      const { message } = await fileMessage(ctx, TEXT, FILE);
      await chat.open(chatId, { message });
    },
    "another agent": async () => {
      const parent = await seedServedAgent(ctx, "parent", {
        message: null,
        dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "^1.0.0" } },
        integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools: ["start_run"] } },
      });
      const message = await withFile();
      play(() => ({ name: "start_run", arguments: { kind: "agent", ...named, message } }));
      await runEnded((await post(`/api/agents/${parent}/run`, {})).id);
    },
  };
  const TEXT_ALONE: typeof DOORS = {
    "the Responses API": () => post("/api/responses", { model: agent, input: TEXT }),
    "a remote run": () =>
      post(
        "/api/runs/remote",
        {
          source: { kind: "registry", packageId: agent },
          spaceId: ctx.defaultSpaceId,
          message: { text: TEXT },
        },
        RUNNER_PROTOCOL_HEADERS,
      ),
  };

  const lastRun = async () => {
    const [run] = await db
      .select()
      .from(runs)
      .where(and(eq(runs.orgId, ctx.orgId), eq(runs.agentName, "Reader")))
      .orderBy(desc(runs.startedAt))
      .limit(1);
    return run!;
  };

  it.each(Object.entries(DOORS))("is the same, its file with it, from %s", async (_, launch) => {
    await launch();
    expect(await runEnded((await lastRun()).id)).toMatchObject({
      status: "success",
      message: { text: TEXT, files: [RECORDED] },
      input: null,
    });
    const task = read.map(lastUserText).find((words) => words.includes(TEXT.trim()));
    expect(task).toContain("notes.txt");
  });

  it.each(Object.entries(TEXT_ALONE))("is the same from %s", async (_, launch) => {
    await launch();
    expect(await lastRun()).toMatchObject({ message: { text: TEXT, files: [] } });
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * The Responses API as an application meets it: the test app behind a real socket, the official
 * client in front of it, and saved agents whose loops run in this process on a scripted model.
 */

import { afterAll, afterEach, beforeAll, beforeEach, spyOn } from "bun:test";
import OpenAI from "openai";
import type { ClientOptions } from "openai";
import type { Hono } from "hono";
import type { AppEnv } from "../../src/types/index.ts";
import { activatePackage } from "../../src/services/space-packages.ts";
import { completionFrame } from "../../../../e2e/helpers/completion-stream.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../src/services/run-launcher/run-transport.ts";
import { setDefaultModel } from "../../src/services/org-models.ts";
import { initRealtime } from "../../src/services/realtime.ts";
import { getTestApp } from "./app.ts";
import { createTestContext, type TestContext } from "./auth.ts";
import { truncateAll } from "./db.ts";
import { registerTestPlatformApp } from "./platform-app.ts";
import { waitForRunPipelineSettled } from "./run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "./runtime-bound-system-packages.ts";
import { scriptModel, seedScriptedModel } from "./scripted-model.ts";
import { seedAgent, seedApiKey, seedPublishedVersion } from "./seed.ts";

interface ServedApp {
  baseURL: string;
  /** The requests received on `/api/responses`, as `METHOD path`, oldest first. */
  received: string[];
  stop(): Promise<void>;
}

/** `app` on an ephemeral port, as production serves it. */
function serveApp(app: Hono<AppEnv>): ServedApp {
  const received: string[] = [];
  const server = Bun.serve({
    port: 0,
    idleTimeout: 255,
    fetch: (request, server) => {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/api/responses")) received.push(`${request.method} ${pathname}`);
      return app.fetch(request, server);
    },
  });
  return {
    baseURL: `http://localhost:${server.port}/api`,
    received,
    stop: () => server.stop(true),
  };
}

/** The official client of an application holding an API key with `scopes`. */
export async function applicationClient(
  served: ServedApp,
  ctx: TestContext,
  {
    scopes = ["agents:run", "runs:read", "runs:cancel"],
    spaceId = ctx.defaultSpaceId,
    ...options
  }: { scopes?: string[]; spaceId?: string } & ClientOptions = {},
): Promise<OpenAI> {
  const key = await seedApiKey({
    orgId: ctx.orgId,
    spaceId,
    createdBy: ctx.user.id,
    scopes,
  });
  return new OpenAI({ baseURL: served.baseURL, apiKey: key.rawKey, ...options });
}

const TEXT = { type: "string" };
const MESSAGE_FIELD = { message: TEXT };
export const CONVERSATION_FIELDS = {
  ...MESSAGE_FIELD,
  history: {
    type: "array",
    items: { type: "object", properties: { role: TEXT, text: TEXT } },
  },
};

/** What an agent's manifest declares to have the platform's `note` tool. */
export const NOTE_TOOL = {
  dependencies: { integrations: { "@appstrate/platform": "^1.0.0" } },
  integrations_configuration: { "@appstrate/platform": { tools: ["note"] } },
};

/**
 * A published agent, active in the context's default space; `fields` are its input's, `message` its
 * message field when it is among them.
 */
export async function seedServedAgent(
  ctx: TestContext,
  name: string,
  {
    fields = MESSAGE_FIELD,
    spaceId = ctx.defaultSpaceId,
    ...manifest
  }: { fields?: Record<string, unknown>; spaceId?: string } & Record<string, unknown> = {},
): Promise<string> {
  const id = `@${ctx.org.slug}/${name}`;
  await seedAgent({
    id,
    orgId: ctx.orgId,
    homeSpaceId: spaceId,
    createdBy: ctx.user.id,
    draftManifest: {
      name: id,
      version: "1.0.0",
      type: "agent",
      schema_version: "0.2",
      input: { schema: { type: "object", properties: fields } },
      ...("message" in fields && !manifest.input
        ? { _meta: { "dev.appstrate/interaction": { message_field: "message" } } }
        : {}),
      ...manifest,
    },
  });
  await seedPublishedVersion(id, "1.0.0");
  await activatePackage({ orgId: ctx.orgId, spaceId }, id);
  return id;
}

interface ResponsesSuite {
  served: ServedApp;
  ctx: TestContext;
  /** An agent taking a `message`, whose model answers "Hello there." unless a test scripts it. */
  agent: string;
  /** The client of an application of `ctx`'s own. */
  client: OpenAI;
}

/** Registers the hooks of a suite; what it returns is made anew before each test. */
export function responsesSuite(): ResponsesSuite {
  const suite = {} as ResponsesSuite;
  let restoreSystemPackages: () => void;
  let transport: ReturnType<typeof inProcessRunTransport>;

  beforeAll(async () => {
    await initRealtime();
    await registerTestPlatformApp();
    suite.served = serveApp(getTestApp());
  });
  afterAll(() => suite.served.stop());

  beforeEach(async () => {
    await truncateAll();
    suite.served.received.length = 0;
    restoreSystemPackages = await installRuntimeBoundSystemPackages();
    suite.ctx = await createTestContext({ orgSlug: "responses" });
    await setDefaultModel(suite.ctx.orgId, await seedScriptedModel(suite.ctx.orgId));
    suite.agent = await seedServedAgent(suite.ctx, "assistant", NOTE_TOOL);
    suite.client = await applicationClient(suite.served, suite.ctx);
    transport = inProcessRunTransport();
    scriptModel(async () => "Hello there.");
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
    restoreSystemPackages();
  });

  return suite;
}

/**
 * The requests that judge the caller of a held answer again: they reach the app in process, never by
 * the socket. `judge` may hold or fail one.
 */
export function watchJudgings(
  judge: (ask: () => Promise<Response>) => Promise<Response> = (ask) => ask(),
) {
  const app = getTestApp();
  const { fetch } = app;
  let made = 0;
  let answered = 0;
  const spy = spyOn(app, "fetch").mockImplementation((request, ...rest) => {
    const ask = async () => fetch(request, ...rest);
    const { pathname } = new URL(request.url);
    if (request.method !== "GET" || !pathname.startsWith("/api/responses/")) return ask();
    made += 1;
    return judge(ask).finally(() => (answered += 1));
  });
  return {
    made: () => made,
    answered: () => answered,
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

interface GatedAnswer {
  response: Response;
  /** Stream one more piece of the text. */
  write(text: string): void;
  /** End the message. */
  end(): void;
}

/** One answer of the scripted model, written piece by piece at the test's own pace. */
export function gatedAnswer(): GatedAnswer {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (opened) => {
      controller = opened;
    },
  });
  const push = (frame: unknown) =>
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
  return {
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    write: (content) => push(completionFrame({ role: "assistant", content })),
    end: () => {
      push(completionFrame({}, "stop"));
      controller.close();
    },
  };
}

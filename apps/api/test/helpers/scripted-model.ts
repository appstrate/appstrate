// SPDX-License-Identifier: Apache-2.0

/**
 * Runs whose loops run in this process against a model the test scripts: the model,
 * the answers to its requests, and the launch and end of a run.
 */

import { afterEach, expect } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { drainProxyMetering } from "../../src/services/llm-proxy/metering.ts";
import { setDefaultModel } from "../../src/services/org-models.ts";
import {
  completionResponse,
  type CompletionAnswer,
} from "../../../../e2e/helpers/completion-stream.ts";
import { PIXEL } from "../../../../packages/runner-pi/test/helpers.ts";
import { getTestApp } from "./app.ts";
import { authHeaders, type TestContext } from "./auth.ts";
import { db } from "./db.ts";
import { waitForRunPipelineSettled, waitUntil } from "./run-connection-fixtures.ts";
import { seedOrgModel, seedOrgModelProviderKey } from "./seed.ts";

const app = getTestApp();

/** A host the tests' egress rules allow. */
const PROVIDER_URL = "https://api.anthropic.test/";

/** Seeds a model speaking chat completions, as {@link scriptModel} does; returns its id. */
export async function seedScriptedModel(
  orgId: string,
  name = "scripted",
  ownerUserId?: string,
): Promise<string> {
  const key = await seedOrgModelProviderKey({
    orgId,
    apiShape: "openai-completions",
    baseUrl: `${PROVIDER_URL}${name}`,
    providerId: "openai-compatible",
    ownerUserId,
  });
  const model = await seedOrgModel({
    orgId,
    configId: key.configId!,
    label: name,
    modelId: name,
    enabled: true,
  });
  return model.id;
}

/** The files a model reads itself. */
export const PNG = Buffer.from(PIXEL, "base64");
export const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

/** Makes a model of `providerId`, taking `input`, the organization's default. */
export async function setNativeModel(
  orgId: string,
  {
    providerId,
    ...model
  }: { providerId: string } & Pick<Parameters<typeof seedOrgModel>[0], "modelId" | "input">,
): Promise<void> {
  const key = await seedOrgModelProviderKey({ orgId, providerId });
  const { id } = await seedOrgModel({
    orgId,
    configId: key.configId!,
    contextWindow: 200_000,
    maxTokens: 8_000,
    enabled: true,
    ...model,
  });
  await setDefaultModel(orgId, id);
}

/**
 * Registers the hooks of a suite that scripts the model of its runs: once those of a test have
 * ended, so does what {@link openAnswer} left open, the network is put back, then `restore` is
 * called. The network is the one of the call, whichever hook then scripts the model.
 */
export function scriptedRuns(restore: () => void = () => {}): void {
  const real = globalThis.fetch;
  afterEach(async () => {
    await waitForRunPipelineSettled();
    for (const end of openAnswers) end();
    const { drained } = await drainProxyMetering(2_000);
    globalThis.fetch = real;
    restore();
    expect(drained, "every streamed answer of the test ended").toBe(true);
  });
}

/** What ends each answer of {@link openAnswer} that is still open. */
const openAnswers = new Set<() => void>();

/**
 * A streamed answer, written as its test goes and open until `end`, or until the test is over
 * ({@link scriptedRuns}). Nothing else ends it: the llm-proxy reads an answer to its end to meter
 * it, whoever stopped listening, and the signal of its request no longer fires once it answered.
 */
export function openAnswer() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (opened) => {
      controller = opened;
    },
    cancel: () => void openAnswers.delete(end),
  });
  const end = () => {
    if (openAnswers.delete(end)) controller.close();
  };
  openAnswers.add(end);
  return {
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    write: (text: string) => controller.enqueue(encoder.encode(text)),
    end,
  };
}

/** The first error the current script threw. */
let scriptFailure: unknown;

type Script = (body: string, signal: AbortSignal) => Promise<CompletionAnswer | Response>;

/** What `script` answers to `request`, naming a tool by the end of its name. */
async function scriptedReply(request: Request, script: Script): Promise<Response> {
  const body = await request.text();
  const { tools = [] } = JSON.parse(body) as { tools?: { function: { name: string } }[] };
  const declared = (suffix: string) =>
    tools.find((tool) => tool.function.name.endsWith(suffix))?.function.name ?? suffix;
  try {
    const reply = await script(body, request.signal);
    if (reply instanceof Response) return reply;
    return completionResponse(
      typeof reply === "string"
        ? reply
        : [reply].flat().map((call) => ({ ...call, name: declared(call.name) })),
    );
  } catch (err) {
    if (request.signal.aborted) throw err;
    scriptFailure ??= err;
    // Ends the run without a retry.
    return Response.json({ error: { message: "The script failed" } }, { status: 400 });
  }
}

/**
 * Answers with `script` every request this process sends a provider, for its runs and the messages
 * of its conversations alike: the llm-proxy in front is the real one, metering included. What it
 * throws, {@link runEnded} throws. {@link scriptedRuns} puts the network back, as does the function
 * it returns.
 */
export function scriptModel(script: Script): () => void {
  scriptFailure = undefined;
  const real = globalThis.fetch;
  const scripted = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input as Request, init);
    const { hostname } = new URL(request.url);
    // Every provider is scripted: nothing but a server of this machine is ever called.
    return ["localhost", "127.0.0.1", "[::1]"].includes(hostname)
      ? real(input, init)
      : scriptedReply(request, script);
  };
  globalThis.fetch = Object.assign(scripted, { preconnect: real.preconnect });
  return () => {
    globalThis.fetch = real;
  };
}

/** The last message of the user in a request {@link scriptModel} answers: the task of its run. */
export function taskOf(body: string): string {
  const { messages } = JSON.parse(body) as {
    messages: { role: string; content: string | { text?: string }[] }[];
  };
  const { content } = messages.findLast(({ role }) => role === "user")!;
  return typeof content === "string" ? content : content.map(({ text }) => text).join("");
}

/** Never answers: rejects once the caller of the request goes away. */
export const hang = (signal: AbortSignal) =>
  new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );

/** Sends `body` as JSON, as the context's user unless `headers` name another caller. */
export const postJson = (
  ctx: TestContext,
  path: string,
  body?: unknown,
  headers: Record<string, string> = authHeaders(ctx),
) =>
  app.request(path, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** What a request that answered `201` created. */
export async function created<T = { id: string }>(response: Response): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json()) as T;
}

/** Launches an inline agent through the route; returns the run's id. */
export async function launchInlineRun(
  ctx: TestContext,
  prompt: string,
  manifest: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const response = await postJson(ctx, "/api/runs/inline", {
    manifest: {
      name: "@inline/ignored",
      version: "0.0.0",
      type: "agent",
      schema_version: "0.2",
      ...manifest,
    },
    prompt,
    ...extra,
  });
  return (await created(response)).id;
}

/** The terminal row of a run. */
export async function runEnded(runId: string): Promise<typeof runs.$inferSelect> {
  let row: typeof runs.$inferSelect | undefined;
  await waitUntil(
    `the end of ${runId}`,
    async () => {
      if (scriptFailure) throw scriptFailure;
      [row] = await db.select().from(runs).where(eq(runs.id, runId));
      return row !== undefined && TERMINAL_RUN_STATUSES.has(row.status);
    },
    14_000,
  );
  return row!;
}

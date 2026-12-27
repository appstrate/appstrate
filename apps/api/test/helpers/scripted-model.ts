// SPDX-License-Identifier: Apache-2.0

/**
 * Runs whose loops run in this process against a model the test scripts: the model,
 * the answers to its requests, and the launch and end of a run.
 */

import { afterEach, beforeEach, expect } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { setDefaultModel } from "../../src/services/org-models.ts";
import {
  inProcessRunTransport,
  setInProcessRunTransport,
} from "../../src/services/run-launcher/run-transport.ts";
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

// Built before any script: building the app hands the runs its own transport.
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
 * ended, their transport is put back, then `restore` is called.
 */
export function scriptedRuns(restore: () => void = () => {}): void {
  let transport: ReturnType<typeof inProcessRunTransport>;
  beforeEach(() => {
    transport = inProcessRunTransport();
  });
  afterEach(async () => {
    await waitForRunPipelineSettled();
    setInProcessRunTransport(transport);
    restore();
  });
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
 * Answers every model request of the runs of this process with `script`. What it throws,
 * {@link runEnded} throws. {@link scriptedRuns} restores the transport.
 */
export function scriptModel(script: Script): void {
  scriptFailure = undefined;
  setInProcessRunTransport({
    provider: inProcessRunTransport().provider,
    platform: (request) => scriptedReply(request, script),
  });
}

/**
 * As {@link scriptModel}, one step further: the llm-proxy is the real one, metering included, and
 * the provider behind it is scripted, for the runs and the messages of conversations alike.
 * Returns what puts the provider back.
 */
export function scriptProvider(script: Script): () => void {
  scriptFailure = undefined;
  const real = globalThis.fetch;
  const scripted = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input as Request, init);
    return request.url.startsWith(PROVIDER_URL)
      ? scriptedReply(request, script)
      : real(input, init);
  };
  globalThis.fetch = Object.assign(scripted, { preconnect: real.preconnect });
  return () => {
    globalThis.fetch = real;
  };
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

// SPDX-License-Identifier: Apache-2.0

/**
 * A run on a wire whose URL names the model requests the upstream id itself, so an alias's loop
 * knows its backing. Nothing the run reports may: neither its events, transcript entries
 * included, nor its result.
 */

import { describe, expect, it } from "bun:test";
import { classifyModelError } from "@appstrate/core/model-error";
import { syntheticAliasErrorBody } from "@appstrate/core/model-swap";
import { buildPiModel } from "../src/pi-model.ts";
import { renameModel } from "../src/transcript/driver.ts";
import {
  createCaptureSink,
  entriesOf,
  makeBundlePackage,
  makeContext,
  makeTestBundle,
  runAgainstStub,
  ScriptedPiRunner,
} from "./helpers.ts";
import { wireResponse } from "./wire-answers.ts";

const BACKING = "gemini-4-argon";
const ALIAS = "house-fast";

const googleModel = (origin: string) =>
  buildPiModel({
    id: BACKING,
    dialect: null,
    apiShape: "google-generative-ai",
    piProvider: "google",
    baseUrl: `${origin}/v1beta`,
    cost: { input: 1, output: 2 },
  });

async function runAlias(respond: (turn: number) => Response) {
  let turn = 0;
  const { requests, sink } = await runAgainstStub({
    model: googleModel,
    respond: () => respond(++turn),
    runner: { modelName: ALIAS, modelRetry: false },
  });
  return { requests, sink, reported: JSON.stringify([sink.events, sink.finalized]) };
}

describe("PiRunner on a model whose public name is not the id it requests", () => {
  it("records and reports the public name, whatever the provider and Pi name", async () => {
    const { requests, sink, reported } = await runAlias((turn) =>
      turn === 1
        ? wireResponse("google-generative-ai", {
            reasoning: "I look.",
            text: "Looking.",
            calls: [{ id: "c1", name: "bash", arguments: { command: "true" } }],
          })
        : Response.json(
            { error: { code: 404, message: `models/${BACKING} is not found.` } },
            { status: 404 },
          ),
    );
    expect(requests.map(({ path }) => path)).toEqual(
      Array(2).fill(`/v1beta/models/${BACKING}:streamGenerateContent`),
    );
    const named = entriesOf(sink.events).flatMap((entry) =>
      entry.kind === "message" && entry.role === "assistant" ? [entry.model] : [],
    );
    expect(named.length).toBeGreaterThan(0);
    expect(new Set(named)).toEqual(new Set([ALIAS]));
    expect(sink.finalized?.status).toBe("failed");
    expect(sink.finalized?.error?.message).toContain(`models/${ALIAS} is not found`);
    expect(reported).not.toContain(BACKING);
  });

  it("reports it when the session throws, in the stack too", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(
      async () => {
        throw new Error(`No API key for google/${BACKING}`);
      },
      { model: googleModel("http://localhost"), modelName: ALIAS },
    );
    await runner.run({
      bundle: makeTestBundle(makeBundlePackage("@test/alias-run", "0.0.0", "agent")),
      context: makeContext(),
      eventSink: sink,
    });
    expect(sink.finalized?.error?.message).toBe(`No API key for google/${ALIAS}`);
    expect(JSON.stringify([sink.events, sink.finalized])).not.toContain(BACKING);
  });

  // The body the proxy answers in place of an alias's upstream error (`syntheticAliasErrorBody`).
  it.each([
    ["an HTTP error", 503, "upstream_unavailable"],
    ["an error frame in a started stream", 429, "rate_limited"],
  ] as const)(
    "reads the status of the proxy's neutral error: %s",
    async (_case, status, category) => {
      const body = syntheticAliasErrorBody({ alias: ALIAS, real: BACKING }, status);
      const chunk = { candidates: [{ content: { role: "model", parts: [{ text: "Look" }] } }] };
      const { sink } = await runAlias(() =>
        status === 503
          ? Response.json(JSON.parse(body), { status })
          : new Response(`data: ${JSON.stringify(chunk)}\r\n\r\ndata: ${body}\r\n\r\n`, {
              headers: { "content-type": "text/event-stream" },
            }),
      );
      const message = sink.finalized!.error!.message;
      expect(message).toContain(`Upstream model error (status ${status})`);
      expect(classifyModelError({ message }).category).toBe(category);
    },
  );

  it("renames a whole id only", () => {
    const text = "google/m-1: models/m-1 is gone, use m-1.5, m-10 or xm-1. See m-1.";
    expect(renameModel(text, "m-1", "$&")).toBe(
      "google/$&: models/$& is gone, use m-1.5, m-10 or xm-1. See $&.",
    );
  });
});

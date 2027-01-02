// SPDX-License-Identifier: Apache-2.0

import type { ModelGenerationSettings } from "../src/model-generation.ts";
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
  fetchRunFiles,
  runProducedFilesPath,
  launchStartRun,
  projectStartRunPayload,
  START_RUN_HOW_TO_ANSWER,
  START_RUN_NOT_YOURS_TO_ANSWER,
  shapeStartRun,
  START_RUN_MAX_MS,
  RUN_CONNECT_OFFERS_HEADER,
  startRunSteps,
  startRunStepsWithFiles,
  type StartRunClientOptions,
} from "../src/start-run-client.ts";
import { AFPS_SCHEMA_URLS, AFPS_SCHEMA_VERSION, agentManifestSchema } from "../src/validation.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(
  fn: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
): typeof fetch {
  return fn as unknown as typeof fetch;
}

async function collectSteps(
  fetchImpl: typeof fetch,
  args: Record<string, unknown>,
  opts: Pick<StartRunClientOptions, "maxMs" | "backoffMs" | "signal" | "launched"> = {},
): Promise<Record<string, unknown>[]> {
  const steps: Record<string, unknown>[] = [];
  for await (const step of startRunSteps(args, {
    origin: "https://test.local",
    headers: { authorization: "Bearer tok", "x-org-id": "org_1" },
    fetch: fetchImpl,
    ...opts,
  })) {
    steps.push(step.payload);
  }
  return steps;
}

describe("start_run client", () => {
  afterEach(() => mock.restore());

  it("follows the run of a call launched already, and launches nothing", async () => {
    const asked: string[] = [];
    const run = { id: "run_1", packageId: "@acme/writer" };
    const fetchImpl = fakeFetch(async (input, init) => {
      asked.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      return jsonResponse({ ...run, status: asked.length === 1 ? "pending" : "success" });
    });
    const args = { kind: "agent", scope: "@acme", name: "writer" };
    const launch = await launchStartRun(args, {
      origin: "https://test.local",
      headers: {},
      fetch: fetchImpl,
    });
    if (!launch.ok) throw new Error("not launched");

    const steps = await collectSteps(fetchImpl, args, { launched: launch.launch });
    expect(steps).toMatchObject([{ id: "run_1" }, { id: "run_1", status: "success", done: true }]);
    expect(asked).toEqual(["POST /api/agents/@acme/writer/run", "GET /api/runs/run_1"]);
  });

  it("launches an agent run, yields the run id, then yields the terminal run", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const responses = [
      jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "pending" }),
      jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "success" }),
    ];
    const fetchImpl = fakeFetch(async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const res = responses.shift();
      if (!res) throw new Error("unexpected fetch");
      return res;
    });

    await expect(
      collectSteps(fetchImpl, {
        kind: "agent",
        scope: "@acme",
        name: "writer",
        input: { topic: "x" },
      }),
    ).resolves.toEqual([
      { id: "run_1", packageId: "@acme/writer", status: "pending", done: false, warnings: [] },
      { id: "run_1", packageId: "@acme/writer", status: "success", done: true, warnings: [] },
    ]);
    expect(calls).toMatchObject([
      {
        url: "https://test.local/api/agents/@acme/writer/run",
        method: "POST",
        body: { input: { topic: "x" } },
      },
      { method: "GET" },
    ]);
    // The whole remaining budget is asked for; the server clamps it to its own ceiling.
    const wait = Number(new URL(calls[1]!.url).searchParams.get("wait"));
    expect(wait).toBeGreaterThan(START_RUN_MAX_MS / 1000 - 5);
    expect(wait).toBeLessThanOrEqual(START_RUN_MAX_MS / 1000);
  });

  it("projects the terminal run onto the documented payload (no metrics leak)", async () => {
    const responses = [
      jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "pending" }),
      jsonResponse({
        id: "run_1",
        packageId: "@acme/writer",
        status: "failed",
        error: "Gmail token expired",
        // Operational fields the model must never see (it quotes them back):
        cost: 0.42,
        tokenUsage: { input: 1200, output: 300 },
        startedAt: "2026-07-01T09:00:00.000Z",
        completedAt: "2026-07-01T09:01:30.000Z",
        result: { summary: "partial" },
      }),
    ];
    const fetchImpl = fakeFetch(async () => {
      const res = responses.shift();
      if (!res) throw new Error("unexpected fetch");
      return res;
    });

    await expect(
      collectSteps(fetchImpl, { kind: "agent", scope: "@acme", name: "writer" }),
    ).resolves.toEqual([
      { id: "run_1", packageId: "@acme/writer", status: "pending", done: false, warnings: [] },
      {
        id: "run_1",
        packageId: "@acme/writer",
        status: "failed",
        done: true,
        result: { summary: "partial" },
        error: "Gmail token expired",
        warnings: [],
      },
    ]);
  });

  it("gives a run's last message as its result when it gave none, once it ended", () => {
    const run = { id: "run_1", packageId: "@acme/writer", status: "success", result: null };
    const said = { ...run, final_message: "Found 3 invoices." };
    const base = { id: "run_1", packageId: "@acme/writer", status: "success", done: true };
    expect(projectStartRunPayload(said, true)).toEqual({
      ...base,
      result: { message: "Found 3 invoices." },
    });
    expect(projectStartRunPayload({ ...run, final_message: null }, true)).toEqual(base);
    expect(projectStartRunPayload({ ...said, result: { output: { n: 3 } } }, true)).toEqual({
      ...base,
      result: { output: { n: 3 } },
    });
    expect(projectStartRunPayload(said, false)).toEqual({ ...base, done: false });
  });

  it("gives what a run that ended on a question asks, beside what it said", () => {
    const questions = [{ question: "Which country?" }];
    const run = {
      id: "run_1",
      packageId: "@acme/writer",
      status: "input_required",
      final_message: "One thing first.",
      question: { asked: { call_id: "call_1", questions } },
    };
    expect(projectStartRunPayload(run, true)).toEqual({
      id: "run_1",
      packageId: "@acme/writer",
      status: "input_required",
      done: true,
      result: { message: "One thing first." },
      question: { questions, how_to_answer: START_RUN_HOW_TO_ANSWER },
    });
    // Nothing asked, or nothing left to read of it.
    expect(projectStartRunPayload({ ...run, question: null }, true)).not.toHaveProperty("question");
    // Whoever the run does not wait for is told so; once it waits for nobody, the refusal says why.
    const told = (awaiting: string | null, can_answer: boolean) =>
      projectStartRunPayload(
        { ...run, question: { asked: { questions }, awaiting, can_answer } },
        true,
      ).question;
    expect(told("user", false)).toEqual({
      questions,
      how_to_answer: START_RUN_NOT_YOURS_TO_ANSWER,
    });
    for (const how of [told("user", true), told(null, false)]) {
      expect(how).toEqual({ questions, how_to_answer: START_RUN_HOW_TO_ANSWER });
    }
  });

  // #1830: the run resource the poll reads does not repeat the launch warnings,
  // so the client carries them from the 201 onto every step.
  it("carries the launch warnings onto the preliminary and terminal steps", async () => {
    const warning = {
      field: "integrations.@appstrate/gmail",
      code: "integration_unbound",
      message: "not connected",
      auth_key: "primary",
    };
    const responses = [
      jsonResponse({
        id: "run_1",
        packageId: "@acme/writer",
        status: "pending",
        warnings: [warning],
      }),
      jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "success" }),
    ];
    const fetchImpl = fakeFetch(async () => {
      const res = responses.shift();
      if (!res) throw new Error("unexpected fetch");
      return res;
    });

    await expect(
      collectSteps(fetchImpl, { kind: "agent", scope: "@acme", name: "writer" }),
    ).resolves.toEqual([
      {
        id: "run_1",
        packageId: "@acme/writer",
        status: "pending",
        done: false,
        warnings: [warning],
      },
      {
        id: "run_1",
        packageId: "@acme/writer",
        status: "success",
        done: true,
        warnings: [warning],
      },
    ]);
  });

  it("keeps the launch warnings on a timed-out wait", async () => {
    const warnings = [{ field: "integrations.@appstrate/gmail", code: "integration_unbound" }];
    const fetchImpl = fakeFetch(async () =>
      jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "pending", warnings }),
    );

    const steps = await collectSteps(
      fetchImpl,
      { kind: "agent", scope: "@acme", name: "writer" },
      { maxMs: 0 },
    );
    expect(steps.at(-1)).toEqual({
      id: "run_1",
      packageId: "@acme/writer",
      status: "pending",
      done: false,
      warnings,
    });
  });

  it("carries an empty warnings list, like REST's required `warnings`", async () => {
    const responses = [
      jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "pending", warnings: [] }),
      jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "success" }),
    ];
    const fetchImpl = fakeFetch(async () => {
      const res = responses.shift();
      if (!res) throw new Error("unexpected fetch");
      return res;
    });

    const steps = await collectSteps(fetchImpl, { kind: "agent", scope: "@acme", name: "writer" });
    expect(steps.map((step) => step.warnings)).toEqual([[], []]);
  });

  it("reports a 2xx launch without a run id as a dispatched failure", async () => {
    const fetchImpl = fakeFetch(async () => jsonResponse({ status: "pending" }, 201));

    await expect(
      collectSteps(fetchImpl, { kind: "agent", scope: "@acme", name: "writer" }),
    ).resolves.toEqual([
      { status: 201, error: "Run launch returned no run id.", launch: { status: "pending" } },
    ]);
  });

  it("validates before dispatching", async () => {
    const fetchImpl = fakeFetch(async () => {
      throw new Error("should not fetch");
    });

    await expect(collectSteps(fetchImpl, { kind: "inline" })).resolves.toEqual([
      {
        code: "missing_argument",
        error: "`manifest` is required for kind:'inline'.",
        arguments: ["manifest"],
      },
    ]);
  });

  it("gives a refusal a code that holds for every argument it lists", async () => {
    const fetchImpl = fakeFetch(async () => {
      throw new Error("should not fetch");
    });
    const refusal = async (args: Record<string, unknown>) => {
      const [step] = await collectSteps(fetchImpl, { kind: "agent", ...args });
      const { code, arguments: listed } = step as { code: string; arguments: string[] };
      return { code, arguments: listed };
    };

    expect(await refusal({})).toEqual({ code: "missing_argument", arguments: ["scope", "name"] });
    // Absent and unusable together: the absent one alone, as missing.
    expect(await refusal({ scope: 42 })).toEqual({ code: "missing_argument", arguments: ["name"] });
    expect(await refusal({ scope: 42, name: null })).toEqual({
      code: "missing_argument",
      arguments: ["name"],
    });
    expect(await refusal({ scope: 42, name: "writer" })).toEqual({
      code: "invalid_argument",
      arguments: ["scope"],
    });
    expect(await refusal({ scope: 42, name: "" })).toEqual({
      code: "invalid_argument",
      arguments: ["scope", "name"],
    });
  });

  it("refuses an undeclared argument as unknown_argument", async () => {
    const fetchImpl = fakeFetch(async () => {
      throw new Error("should not fetch");
    });

    const steps = await collectSteps(fetchImpl, {
      kind: "agent",
      scope: "@acme",
      name: "writer",
      contextFiles: [],
    });
    expect(steps).toMatchObject([
      {
        code: "unknown_argument",
        arguments: ["contextFiles"],
        accepted: expect.arrayContaining(["context_files"]),
      },
    ]);
  });

  it("rejects an unparseable agent reference before dispatching", async () => {
    const fetchImpl = fakeFetch(async () => {
      throw new Error("should not fetch");
    });

    // Scope missing its leading `@` — encodePackageIdPath refuses it; the
    // client must fail fast instead of building a path the routes 404.
    await expect(
      collectSteps(fetchImpl, { kind: "agent", scope: "acme", name: "writer" }),
    ).resolves.toEqual([
      {
        code: "invalid_argument",
        error: "Invalid agent reference: acme/writer (expected @scope/name).",
        arguments: ["scope", "name"],
      },
    ]);
  });

  it("rejects an inline run without a top-level prompt before dispatching", async () => {
    const fetchImpl = fakeFetch(async () => {
      throw new Error("should not fetch");
    });

    const steps = await collectSteps(fetchImpl, { kind: "inline", manifest: { name: "tmp" } });
    expect(steps).toHaveLength(1);
    expect(steps[0]?.error).toContain("top-level argument");
  });

  it("tells the caller to move a prompt nested inside the manifest", async () => {
    const fetchImpl = fakeFetch(async () => {
      throw new Error("should not fetch");
    });

    const steps = await collectSteps(fetchImpl, {
      kind: "inline",
      manifest: { name: "tmp", prompt: "do it" },
    });
    expect(steps).toHaveLength(1);
    expect(steps[0]?.error).toContain("found inside `manifest`");
  });

  it("returns a bounded timeout payload", async () => {
    const fetchImpl = fakeFetch(async () =>
      jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "pending" }),
    );

    await expect(
      collectSteps(fetchImpl, { kind: "agent", scope: "@acme", name: "writer" }, { maxMs: 0 }),
    ).resolves.toEqual([
      { id: "run_1", packageId: "@acme/writer", status: "pending", done: false, warnings: [] },
      // `done` alone says the wait ended: no `error`, which only ever reports the run's failure.
      { id: "run_1", packageId: "@acme/writer", status: "pending", done: false, warnings: [] },
    ]);
  });

  it("does not let an in-flight long poll overrun the wait budget", async () => {
    const calls: string[] = [];
    const fetchImpl = fakeFetch(async (input, init) => {
      calls.push(String(input));
      if (String(input).endsWith("/run")) {
        return jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "pending" });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      });
    });

    // The budget counts the launch: on a stopped clock it takes none of it, so the poll always starts.
    spyOn(performance, "now").mockReturnValue(0);
    // Not `.resolves`, which blocks past the test's own timeout on a poll nothing ends.
    const steps = await collectSteps(
      fetchImpl,
      { kind: "agent", scope: "@acme", name: "writer" },
      { maxMs: 5, backoffMs: 0 },
    );
    expect(steps).toEqual([
      { id: "run_1", packageId: "@acme/writer", status: "pending", done: false, warnings: [] },
      // `done` alone says the wait ended: no `error`, which only ever reports the run's failure.
      { id: "run_1", packageId: "@acme/writer", status: "pending", done: false, warnings: [] },
    ]);
    expect(calls).toEqual([
      "https://test.local/api/agents/@acme/writer/run",
      "https://test.local/api/runs/run_1?wait=0",
    ]);
  });

  it("enriches the terminal step with the run's published files", async () => {
    const fetchImpl = fakeFetch(async (input) => {
      const url = String(input);
      if (url.endsWith("/run")) {
        return jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "pending" });
      }
      if (url.includes("/api/files")) {
        return jsonResponse({
          object: "list",
          data: [
            {
              id: "file_1",
              uri: "appfile://file_1",
              name: "report.html",
              mime: "text/html",
              size: 2048,
              purpose: "agent_output",
              runId: "run_1",
            },
          ],
          hasMore: false,
        });
      }
      // GET /api/runs/run_1?wait=…
      return jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "success" });
    });

    const steps: Record<string, unknown>[] = [];
    for await (const step of startRunStepsWithFiles(
      { kind: "agent", scope: "@acme", name: "writer" },
      { origin: "https://test.local", headers: { authorization: "Bearer tok" }, fetch: fetchImpl },
    )) {
      steps.push(step.payload);
    }

    expect(steps[0]).toEqual({
      id: "run_1",
      packageId: "@acme/writer",
      status: "pending",
      done: false,
      warnings: [],
    });
    expect(steps[1]).toEqual({
      id: "run_1",
      packageId: "@acme/writer",
      status: "success",
      done: true,
      warnings: [],
      files: [
        {
          id: "file_1",
          uri: "appfile://file_1",
          name: "report.html",
          mime: "text/html",
          size: 2048,
        },
      ],
    });
  });

  it("leaves the payload file-free when the run published none", async () => {
    const fetchImpl = fakeFetch(async (input) => {
      const url = String(input);
      if (url.endsWith("/run")) {
        return jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "pending" });
      }
      if (url.includes("/api/files")) {
        return jsonResponse({ object: "list", data: [], hasMore: false });
      }
      return jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "success" });
    });

    const steps: Record<string, unknown>[] = [];
    for await (const step of startRunStepsWithFiles(
      { kind: "agent", scope: "@acme", name: "writer" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    )) {
      steps.push(step.payload);
    }
    expect(steps[1]).not.toHaveProperty("files");
  });

  it("reads no files and keeps no outcome for a run still going", async () => {
    const urls: string[] = [];
    const fetchImpl = fakeFetch(async (input) => {
      urls.push(String(input));
      if (String(input).includes("/api/files")) throw new Error("no file read before done");
      return jsonResponse({ id: "run_1", packageId: "@acme/writer", status: "running" });
    });

    const steps: Record<string, unknown>[] = [];
    for await (const step of startRunStepsWithFiles(
      { kind: "agent", scope: "@acme", name: "writer" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl, maxMs: 0 },
    )) {
      steps.push(step.payload);
    }
    expect(steps.at(-1)).toEqual({
      id: "run_1",
      packageId: "@acme/writer",
      status: "running",
      done: false,
      warnings: [],
    });
    expect(urls.some((url) => url.includes("/api/files"))).toBe(false);
  });

  it("asks for what the run output, never for what it only consumed", () => {
    const path = runProducedFilesPath("run_abc");
    expect(path).toContain("runId=run_abc");
    expect(path).toContain("purpose=agent_output");
  });

  it("fetchRunFiles keeps only files this run produced", async () => {
    // The files container of a run also holds the files mounted as its
    // INPUT — a chained `appfile://` from an earlier run carries
    // `purpose: 'agent_output'` too, so only its `runId` distinguishes it.
    const fetchImpl = fakeFetch(async () =>
      jsonResponse({
        object: "list",
        data: [
          {
            id: "file_in",
            uri: "appfile://file_in",
            name: "input.pdf",
            mime: "application/pdf",
            size: 10,
            purpose: "agent_output",
            runId: "run_0",
          },
          {
            id: "file_out",
            uri: "appfile://file_out",
            name: "report.html",
            mime: "text/html",
            size: 20,
            purpose: "agent_output",
            runId: "run_1",
          },
          {
            id: "file_detached",
            uri: "appfile://file_detached",
            name: "orphan.txt",
            mime: "text/plain",
            size: 30,
            purpose: "agent_output",
            runId: null,
          },
        ],
        hasMore: false,
      }),
    );

    await expect(
      fetchRunFiles("run_1", {
        origin: "https://test.local",
        headers: {},
        fetch: fetchImpl,
      }),
    ).resolves.toEqual([
      {
        id: "file_out",
        uri: "appfile://file_out",
        name: "report.html",
        mime: "text/html",
        size: 20,
      },
    ]);
  });

  it("fetchRunFiles swallows a non-2xx response", async () => {
    const fetchImpl = fakeFetch(async () => jsonResponse({ error: "nope" }, 500));
    await expect(
      fetchRunFiles("run_1", {
        origin: "https://test.local",
        headers: {},
        fetch: fetchImpl,
      }),
    ).resolves.toEqual([]);
  });

  it("honors abort before dispatching", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const fetchImpl = fakeFetch(async () => {
      throw new Error("should not fetch");
    });

    await expect(
      collectSteps(
        fetchImpl,
        { kind: "agent", scope: "@acme", name: "writer" },
        {
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow("stop");
  });
});

describe("launchStartRun launch body", () => {
  const defaultInlineManifest = (overrides: Record<string, unknown>) => ({
    $schema: AFPS_SCHEMA_URLS.agent,
    schema_version: AFPS_SCHEMA_VERSION,
    type: "agent",
    version: "1.0.0",
    dependencies: { integrations: { "@appstrate/platform": "^1.0.0" } },
    integrations_configuration: { "@appstrate/platform": { tools: ["log"] } },
    output: { schema: { type: "object", properties: {}, additionalProperties: true } },
    ...overrides,
  });

  function captureLaunch(): {
    fetchImpl: typeof fetch;
    captured: () => { url: string; method: string; body: unknown } | undefined;
  } {
    let seen: { url: string; method: string; body: unknown } | undefined;
    const fetchImpl = fakeFetch(async (input, init) => {
      seen = {
        url: String(input),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      return jsonResponse({ id: "run_1", status: "pending" });
    });
    return { fetchImpl, captured: () => seen };
  }

  it("kind:inline materializes a minimal manifest and forwards prompt and input", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "inline",
        manifest: { display_name: "Analyse café" },
        prompt: "do it",
        input: { screenshot: "appfile://file_abc12345" },
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(true);
    expect(captured()).toMatchObject({
      url: "https://test.local/api/runs/inline",
      method: "POST",
      body: {
        manifest: defaultInlineManifest({
          name: "@inline/analyse-cafe",
          display_name: "Analyse café",
        }),
        prompt: expect.stringContaining("do it"),
        input: { screenshot: "appfile://file_abc12345" },
      },
    });
    const body = captured()?.body as { manifest?: unknown } | undefined;
    expect(agentManifestSchema.safeParse(body?.manifest).success).toBe(true);
  });

  it("kind:inline preserves every field of a complete deterministic manifest", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const manifest = {
      $schema: "https://example.test/custom-agent.schema.json",
      schema_version: "0.1",
      name: "@custom/deterministic-report",
      display_name: "Rapport déterministe",
      type: "agent",
      version: "7.3.1",
      description: "Exact caller-owned contract",
      timeout: 42,
      dependencies: {
        integrations: { "@appstrate/gmail": "^1.2.0", "@appstrate/platform": "^1.3.0" },
      },
      integrations_configuration: {
        "@appstrate/gmail": { tools: ["api_call"] },
        "@appstrate/platform": { tools: ["log", "note"] },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["count"],
          properties: { count: { type: "integer" } },
        },
        property_order: ["count"],
      },
      _meta: { "example.test/mode": "strict" },
    };

    const result = await launchStartRun(
      {
        kind: "inline",
        manifest,
        prompt: "Write the requested report to outputs/report.html.",
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(true);
    expect((captured()?.body as { manifest?: unknown } | undefined)?.manifest).toEqual(manifest);
    expect((captured()?.body as { prompt?: string } | undefined)?.prompt).toBe(
      "Write the requested report to outputs/report.html.",
    );
  });

  /** The manifest `launchStartRun` sends for an inline run of `manifest`. */
  async function materialized(manifest: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { fetchImpl, captured } = captureLaunch();
    const result = await launchStartRun(
      { kind: "inline", manifest, prompt: "do it" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );
    expect(result.ok).toBe(true);
    return (captured()?.body as { manifest: Record<string, unknown> }).manifest;
  }

  const PLATFORM_DEPENDENCY = { integrations: { "@appstrate/platform": "^1.0.0" } };

  // `configuration: undefined` asserts the manifest has no `integrations_configuration`.
  it.each<[string, Record<string, unknown>, unknown, unknown]>([
    [
      "adds the platform entry beside a caller-declared integration",
      {
        dependencies: {
          integrations: { "@appstrate/gmail": "^1.2.0" },
          skills: { "@acme/triage": "^1.0.0" },
        },
        integrations_configuration: { "@appstrate/gmail": { tools: ["api_call"] } },
      },
      {
        integrations: { "@appstrate/gmail": "^1.2.0", "@appstrate/platform": "^1.0.0" },
        skills: { "@acme/triage": "^1.0.0" },
      },
      {
        "@appstrate/gmail": { tools: ["api_call"] },
        "@appstrate/platform": { tools: ["log"] },
      },
    ],
    [
      "adds the platform entry to dependencies that declare no integrations",
      { dependencies: { skills: { "@acme/x": "*" } } },
      { skills: { "@acme/x": "*" }, ...PLATFORM_DEPENDENCY },
      { "@appstrate/platform": { tools: ["log"] } },
    ],
    [
      "keeps a caller-written platform entry exactly",
      {
        dependencies: { integrations: { "@appstrate/platform": "^1.4.0" } },
        integrations_configuration: { "@appstrate/platform": { tools: [] } },
      },
      { integrations: { "@appstrate/platform": "^1.4.0" } },
      { "@appstrate/platform": { tools: [] } },
    ],
    [
      "injects no platform configuration when the caller declares the dependency alone",
      { dependencies: PLATFORM_DEPENDENCY },
      PLATFORM_DEPENDENCY,
      undefined,
    ],
    [
      "adds the dependency beside a caller-written platform configuration",
      { integrations_configuration: { "@appstrate/platform": { tools: ["note"] } } },
      PLATFORM_DEPENDENCY,
      { "@appstrate/platform": { tools: ["note"] } },
    ],
    [
      "leaves a non-object dependencies value as written",
      { dependencies: "^1.0.0" },
      "^1.0.0",
      undefined,
    ],
    [
      "leaves a non-object dependencies.integrations value as written",
      { dependencies: { integrations: [] } },
      { integrations: [] },
      undefined,
    ],
    [
      "leaves a non-object integrations_configuration string as written",
      { integrations_configuration: "log" },
      PLATFORM_DEPENDENCY,
      "log",
    ],
    [
      "leaves a non-object integrations_configuration array as written",
      { integrations_configuration: ["log"] },
      PLATFORM_DEPENDENCY,
      ["log"],
    ],
  ])("kind:inline %s", async (_, fields, dependencies, configuration) => {
    const manifest = await materialized({ display_name: "Inline", ...fields });
    expect(manifest.dependencies).toEqual(dependencies);
    if (configuration === undefined) {
      expect(manifest).not.toHaveProperty("integrations_configuration");
    } else {
      expect(manifest.integrations_configuration).toEqual(configuration);
    }
  });

  it("kind:inline gives a child run's manifest neither an `output` schema nor a dependency", () => {
    const shaped = (manifest: Record<string, unknown>) => {
      const result = shapeStartRun(
        { kind: "inline", manifest, prompt: "do it" },
        { childRun: true },
      );
      if (!result.ok || result.request.kind !== "inline") throw new Error("expected a launch");
      return result.request.manifest;
    };
    const bare = shaped({ display_name: "Inline" });
    expect(bare).toMatchObject({ name: "@inline/inline", type: "agent", version: "1.0.0" });
    for (const field of ["output", "dependencies", "integrations_configuration"]) {
      expect(bare).not.toHaveProperty(field);
    }
    const own = {
      output: { schema: { type: "object", properties: { n: { type: "number" } } } },
      dependencies: { integrations: { "@appstrate/gmail": "^1.2.0" } },
      integrations_configuration: { "@appstrate/platform": { tools: ["note"] } },
    };
    expect(shaped({ display_name: "Inline", ...own })).toMatchObject(own);
    expect(shaped({ display_name: "Inline", ...own }).dependencies).toEqual(own.dependencies);
  });

  it("kind:inline gives a run that answers in text no default `output`, and keeps one of its own", () => {
    const manifestOf = (manifest: Record<string, unknown>) => {
      const args = { kind: "inline", manifest, prompt: "do it" };
      const result = shapeStartRun(args, { textAnswer: true });
      if (!result.ok || result.request.kind !== "inline") throw new Error("expected a launch");
      return result.request.manifest;
    };
    const bare = manifestOf({ display_name: "Inline" });
    expect(bare).not.toHaveProperty("output");
    expect(bare).toMatchObject({ dependencies: PLATFORM_DEPENDENCY });
    const output = { schema: { type: "object", properties: { n: { type: "number" } } } };
    expect(manifestOf({ display_name: "Inline", output })).toMatchObject({ output });
  });

  it("an unknown argument is refused with the arguments of the caller's own tool", () => {
    const refused = shapeStartRun(
      { kind: "inline", files: [] },
      { callerArguments: ["workspace", "wait"] },
    );
    if (refused.ok) throw new Error("expected a refusal");
    const { code, error, accepted } = refused.step.payload;
    expect(code).toBe("unknown_argument");
    expect(error).toContain("`files`");
    expect(error).toContain("`workspace`, `wait`");
    expect(accepted).toContain("workspace");
  });

  it("kind:inline rejects a minimal manifest with no usable identity before dispatch", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      { kind: "inline", manifest: { dependencies: {} }, prompt: "do it" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(
      String((result as { step: { payload: { error?: string } } }).step.payload.error),
    ).toMatch(/display_name.*name/);
    expect(captured()).toBeUndefined();
  });

  it("kind:inline omits input when none is provided", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      { kind: "inline", manifest: { name: "tmp" }, prompt: "do it" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(captured()?.body).toEqual({
      manifest: defaultInlineManifest({ name: "tmp" }),
      prompt: expect.stringContaining("do it"),
    });
  });

  it("kind:agent forwards input in the launch body", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      { kind: "agent", scope: "@acme", name: "writer", input: { topic: "x" } },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(captured()).toMatchObject({
      url: "https://test.local/api/agents/@acme/writer/run",
      method: "POST",
      body: { input: { topic: "x" } },
    });
  });

  // Fan-in by reference: the tool argument has to survive body construction,
  // otherwise the model is told the files were delivered and nothing is
  // mounted — the silent failure this feature exists to remove.
  it("kind:inline forwards context_files", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "compile",
        context_files: ["appfile://file_abc12345", "appfile://file_def67890"],
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(captured()?.body).toMatchObject({
      context_files: ["appfile://file_abc12345", "appfile://file_def67890"],
    });
  });

  // The user's choice, an option of the client: it wins over the tool's arguments.
  it("kind:inline writes the caller's inlineRunModel into the launch body", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      { kind: "inline", manifest: { name: "tmp" }, prompt: "do it" },
      {
        origin: "https://test.local",
        headers: {},
        fetch: fetchImpl,
        inlineRunModel: { modelId: "model_chat", generation: { reasoning_level: "high" } },
      },
    );

    expect(captured()?.body).toMatchObject({
      modelId: "model_chat",
      generation: { reasoning_level: "high" },
    });
  });

  it("kind:inline sends no generation when inlineRunModel carries none", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      { kind: "inline", manifest: { name: "tmp" }, prompt: "do it" },
      {
        origin: "https://test.local",
        headers: {},
        fetch: fetchImpl,
        inlineRunModel: { modelId: "model_chat" },
      },
    );

    const body = captured()?.body as Record<string, unknown>;
    expect(body.modelId).toBe("model_chat");
    expect("generation" in body).toBe(false);
  });

  it("kind:agent ignores inlineRunModel: an agent keeps its own model", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      { kind: "agent", scope: "@acme", name: "triage" },
      {
        origin: "https://test.local",
        headers: {},
        fetch: fetchImpl,
        inlineRunModel: { modelId: "model_chat", generation: { temperature: 0.2 } },
      },
    );

    expect(captured()?.body).toBeUndefined();
  });

  it("sends the call's model and reasoning level, for either kind", async () => {
    for (const base of [
      { kind: "inline", manifest: { name: "tmp" }, prompt: "do it" },
      { kind: "agent", scope: "@acme", name: "triage" },
    ]) {
      const { fetchImpl, captured } = captureLaunch();
      await launchStartRun(
        { ...base, modelId: "model_x", reasoning_level: "high" },
        { origin: "https://test.local", headers: {}, fetch: fetchImpl },
      );
      expect(captured()?.body).toMatchObject({
        modelId: "model_x",
        generation: { reasoning_level: "high" },
      });
    }
  });

  it("refuses a model or a level the platform cannot read, before the launch", async () => {
    for (const [argument, value] of [
      ["modelId", ""],
      ["modelId", { id: "model_x" }],
      ["reasoning_level", "extreme"],
    ] as const) {
      const { fetchImpl, captured } = captureLaunch();
      const result = await launchStartRun(
        { kind: "agent", scope: "@acme", name: "triage", [argument]: value },
        { origin: "https://test.local", headers: {}, fetch: fetchImpl },
      );
      expect(result).toMatchObject({
        ok: false,
        step: { payload: { code: "invalid_argument", arguments: [argument] } },
      });
      expect(captured()).toBeUndefined();
    }
  });

  it("refuses an inline call naming another model or level than the user chose", async () => {
    const launch = async (args: Record<string, unknown>, generation?: ModelGenerationSettings) => {
      const { fetchImpl, captured } = captureLaunch();
      const result = await launchStartRun(
        { kind: "inline", manifest: { name: "tmp" }, prompt: "do it", ...args },
        {
          origin: "https://test.local",
          headers: {},
          fetch: fetchImpl,
          inlineRunModel: { modelId: "model_chat", ...(generation && { generation }) },
        },
      );
      return { result, body: captured()?.body };
    };

    const refused = await launch(
      { modelId: "model_x", reasoning_level: "high" },
      { reasoning_level: "low" },
    );
    expect(refused.result).toMatchObject({
      ok: false,
      step: {
        payload: { code: "invalid_argument", arguments: ["modelId", "reasoning_level"] },
      },
    });
    expect(refused.body).toBeUndefined();

    // The user set no level: the call's stands, beside what they did set.
    const { body } = await launch({ reasoning_level: "high" }, { temperature: 0.3 });
    expect(body).toMatchObject({
      modelId: "model_chat",
      generation: { reasoning_level: "high", temperature: 0.3 },
    });
  });

  it("kind:inline omits an empty context_files", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "do it",
        context_files: [],
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(captured()?.body).toEqual({
      manifest: defaultInlineManifest({ name: "tmp" }),
      prompt: expect.stringContaining("do it"),
    });
  });

  // The launch body is built from an allowlist: an argument nobody names is
  // dropped before the HTTP call, the route never sees it, and the run would
  // launch with nothing mounted while every layer reports success. The refusal
  // is the only place that signal can exist.
  it("kind:inline refuses an undeclared file-argument spelling", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "compile",
        attachments: ["appfile://file_abc12345"],
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(
      String((result as { step: { payload: { error?: string } } }).step.payload.error),
    ).toMatch(/Unknown argument `attachments`/);
    // Nothing launched — the model is told to resend, not handed a fileless run.
    expect(captured()).toBeUndefined();
  });

  it("refuses it even when the canonical spelling is also present", async () => {
    // Ambiguity resolves to a refusal, not to a silent preference: two file
    // lists in one call means the caller believes something untrue about the
    // tool, and picking one would launch a run it did not ask for.
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "compile",
        context_files: ["appfile://file_abc12345"],
        attachments: ["appfile://file_def67890"],
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(captured()).toBeUndefined();
  });

  // A wrong-typed argument used to be indistinguishable from an absent one:
  // dropped on the floor, run launched with no file, nothing anywhere saying so.
  it("refuses a context_files that is not an array instead of dropping it", async () => {
    for (const value of ["appfile://file_abc12345", '["appfile://file_abc12345"]', 42]) {
      const { fetchImpl, captured } = captureLaunch();

      const result = await launchStartRun(
        { kind: "inline", manifest: { name: "tmp" }, prompt: "compile", context_files: value },
        { origin: "https://test.local", headers: {}, fetch: fetchImpl },
      );

      expect(result.ok).toBe(false);
      expect(
        String((result as { step: { payload: { error?: string } } }).step.payload.error),
      ).toMatch(/`context_files` must be a JSON array of appfile:\/\/ URIs/);
      // Nothing was launched — the model gets the signal, not a fileless run.
      expect(captured()).toBeUndefined();
    }
  });

  it("kind:agent rejects context_files before dispatch (never silently drops it)", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "agent",
        scope: "@acme",
        name: "writer",
        context_files: ["appfile://file_abc12345"],
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(
      String((result as { step: { payload: { error?: string } } }).step.payload.error),
    ).toMatch(/only supported for kind:'inline'/);
    // No run was launched.
    expect(captured()).toBeUndefined();
  });

  it("kind:agent refuses what defines an inline run, and says where the message goes", async () => {
    for (const [args, named] of [
      [{ prompt: "I need two days off" }, ["prompt"]],
      [{ manifest: { name: "tmp" } }, ["manifest"]],
      [{ manifest: { name: "tmp" }, prompt: "Hi" }, ["manifest", "prompt"]],
    ] as const) {
      const { fetchImpl, captured } = captureLaunch();

      const result = await launchStartRun(
        { kind: "agent", scope: "@acme", name: "writer", ...args },
        { origin: "https://test.local", headers: {}, fetch: fetchImpl },
      );

      expect(result.ok).toBe(false);
      const { payload } = (result as { step: { payload: Record<string, unknown> } }).step;
      expect(payload).toMatchObject({ code: "invalid_argument", arguments: named });
      expect(String(payload.error)).toContain(
        "Say what this run must do in `message` when the agent takes one, else in `input`",
      );
      expect(captured()).toBeUndefined();
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ["agent", { kind: "agent", scope: "@acme", name: "writer", input: { topic: "Leave" } }],
    ["inline", { kind: "inline", manifest: { display_name: "Leave" }, prompt: "Read them" }],
    ["answer", { kind: "answer", previous_response_id: "run_0", answer: "Monthly" }],
  ])("kind:%s sends its `message` as it is, or refuses one it cannot read", async (_, call) => {
    const { fetchImpl, captured } = captureLaunch();
    const options = { origin: "https://test.local", headers: {}, fetch: fetchImpl };
    for (const message of ["Two days off", ["Two days off"]]) {
      expect(await launchStartRun({ ...call, message }, options)).toMatchObject({
        ok: false,
        step: {
          payload: {
            code: "invalid_argument",
            arguments: ["message"],
            error: expect.stringContaining('`{"text": "…", "files": ["appfile://file_abc123"]}`'),
          },
        },
      });
    }
    expect(captured()).toBeUndefined();
    const message = { text: " Two days off\n", files: ["upload://upl_1"] };
    expect((await launchStartRun({ ...call, message }, options)).ok).toBe(true);
    expect(captured()!.body).toMatchObject({ message });
  });

  it("kind:agent launches when a model fills the inline arguments with nothing", async () => {
    const { fetchImpl, captured } = captureLaunch();
    const result = await launchStartRun(
      { kind: "agent", scope: "@acme", name: "writer", input: { message: "Hi" }, prompt: "" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );
    expect(result.ok).toBe(true);
    expect(captured()).toBeDefined();
  });

  it("kind:agent continues the run previous_response_id names", async () => {
    const { fetchImpl, captured } = captureLaunch();
    const result = await launchStartRun(
      {
        kind: "agent",
        scope: "@acme",
        name: "writer",
        input: { message: "Shorter" },
        previous_response_id: "run_0",
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );
    expect(result.ok).toBe(true);
    expect(captured()?.body).toEqual({
      input: { message: "Shorter" },
      previous_response_id: "run_0",
    });
  });

  it("kind:inline continues the run previous_response_id names", async () => {
    const { fetchImpl, captured } = captureLaunch();
    const manifest = { display_name: "Report" };
    const result = await launchStartRun(
      { kind: "inline", manifest, prompt: "Shorter", previous_response_id: "run_0" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );
    expect(result.ok).toBe(true);
    expect(captured()?.body).toMatchObject({
      manifest: expect.objectContaining(manifest),
      prompt: "Shorter",
      previous_response_id: "run_0",
    });
  });

  it("refuses a previous_response_id the launch could not honour, before dispatch", async () => {
    const { fetchImpl, captured } = captureLaunch();
    const agent = { kind: "agent", scope: "@acme", name: "writer" };
    const inline = { kind: "inline", manifest: { display_name: "Report" }, prompt: "do it" };
    for (const args of [
      { ...agent, previous_response_id: "" },
      { ...agent, previous_response_id: null },
      { ...agent, previous_response_id: ["run_0"] },
      { ...inline, previous_response_id: "" },
    ]) {
      const result = await launchStartRun(args, {
        origin: "https://test.local",
        headers: {},
        fetch: fetchImpl,
      });
      expect(result).toMatchObject({
        ok: false,
        step: { payload: { code: "invalid_argument", arguments: ["previous_response_id"] } },
      });
    }
    expect(captured()).toBeUndefined();
  });

  it("kind:answer answers the run that asked, by its own route", async () => {
    const overrides = { "@acme/crm": ["conn_1"] };
    for (const [answer, reply] of [
      [{ answers: [{ choices: ["PDF"] }] }, { answers: [{ choices: ["PDF"] }] }],
      ["PDF", { answers: [{ text: "PDF" }] }],
      [{ skipped: true }, { skipped: true }],
    ] as const) {
      const { fetchImpl, captured } = captureLaunch();
      const result = await launchStartRun(
        {
          kind: "answer",
          previous_response_id: "run_0",
          answer,
          connection_overrides: overrides,
          // A model fills in what it does not use.
          scope: "",
          input: {},
        },
        {
          origin: "https://test.local",
          headers: {},
          fetch: fetchImpl,
          inlineRunModel: { modelId: "sonnet" },
        },
      );
      expect(result.ok).toBe(true);
      expect(captured()).toEqual({
        url: "https://test.local/api/runs/run_0/answer",
        method: "POST",
        body: { ...reply, connection_overrides: overrides },
      });
    }
  });

  it("kind:answer refuses what the run that asked settles, and an answer it cannot read", async () => {
    const answering = { kind: "answer", previous_response_id: "run_0", answer: "PDF" };
    for (const [args, code, named] of [
      [{ ...answering, input: { message: "PDF" } }, "invalid_argument", ["input"]],
      [
        { ...answering, modelId: "sonnet", prompt: "Go" },
        "invalid_argument",
        ["prompt", "modelId"],
      ],
      [{ kind: "answer", answer: "PDF" }, "missing_argument", ["previous_response_id"]],
      [{ kind: "answer", previous_response_id: "run_0" }, "missing_argument", ["answer"]],
      [{ ...answering, answer: { text: "PDF" } }, "invalid_argument", ["answer"]],
      [
        { kind: "agent", scope: "@acme", name: "writer", answer: "PDF" },
        "invalid_argument",
        ["answer"],
      ],
    ] as const) {
      const { fetchImpl, captured } = captureLaunch();
      const result = await launchStartRun(args, {
        origin: "https://test.local",
        headers: {},
        fetch: fetchImpl,
      });
      const { payload } = (result as { step: { payload: Record<string, unknown> } }).step;
      expect(payload).toMatchObject({ code });
      expect([...(payload.arguments as string[])].sort()).toEqual([...named].sort());
      expect(captured()).toBeUndefined();
    }
  });

  // `connection_overrides` is the documented retry for a 409
  // `must_choose_connection`. Dropped anywhere along the way, every retry hits
  // the same 409 with nothing saying why, and the model has no way out.
  it("kind:inline forwards connection_overrides", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "do it",
        connection_overrides: { "@appstrate/gmail": ["conn_abc"] },
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(captured()).toMatchObject({
      url: "https://test.local/api/runs/inline",
      method: "POST",
      body: { connection_overrides: { "@appstrate/gmail": ["conn_abc"] } },
    });
  });

  it("kind:agent forwards connection_overrides", async () => {
    const { fetchImpl, captured } = captureLaunch();

    await launchStartRun(
      {
        kind: "agent",
        scope: "@acme",
        name: "writer",
        connection_overrides: { "@appstrate/gmail": ["conn_abc"] },
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(captured()).toMatchObject({
      url: "https://test.local/api/agents/@acme/writer/run",
      method: "POST",
      body: { connection_overrides: { "@appstrate/gmail": ["conn_abc"] } },
    });
  });

  // Absent and present-but-empty are different requests: an omitted argument
  // leaves the launch body untouched, while `{}` is a well-shaped map and
  // travels like any other rather than being folded back into "no argument".
  it("omits connection_overrides when absent and forwards an empty map when present", async () => {
    const absent = captureLaunch();
    await launchStartRun(
      { kind: "inline", manifest: { name: "tmp" }, prompt: "do it" },
      { origin: "https://test.local", headers: {}, fetch: absent.fetchImpl },
    );
    expect(Object.keys(absent.captured()?.body as Record<string, unknown>)).not.toContain(
      "connection_overrides",
    );

    const empty = captureLaunch();
    const result = await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "do it",
        connection_overrides: {},
      },
      { origin: "https://test.local", headers: {}, fetch: empty.fetchImpl },
    );
    expect(result.ok).toBe(true);
    expect(empty.captured()?.body).toMatchObject({ connection_overrides: {} });
  });

  it("rejects a JSON-encoded connection_overrides string before dispatch", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "do it",
        connection_overrides: JSON.stringify({ "@appstrate/gmail": ["conn_abc"] }),
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(
      String((result as { step: { payload: { error?: string } } }).step.payload.error),
    ).toMatch(/must be a JSON object/);
    expect(captured()).toBeUndefined();
  });

  // Presence is what is refused, not one enumerated mistake: every non-object
  // shape reaches the same dead end as the JSON-encoded string above.
  it.each([
    ["an array", [{ "@appstrate/gmail": ["conn_abc"] }]],
    ["a number", 42],
    ["a boolean", true],
    ["explicit null", null],
  ])("rejects connection_overrides given as %s before dispatch", async (_label, value) => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "do it",
        connection_overrides: value,
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(
      String((result as { step: { payload: { error?: string } } }).step.payload.error),
    ).toMatch(/must be a JSON object/);
    expect(captured()).toBeUndefined();
  });

  // Several ids under one key is the whole point of the array shape — binding
  // two connections of one integration in a single run. A client that kept
  // only the first id fails here.
  it("forwards several connection ids under one integration verbatim", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "do it",
        connection_overrides: { "@appstrate/ssh": ["conn_web1", "conn_db"] },
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(true);
    expect(captured()?.body).toMatchObject({
      connection_overrides: { "@appstrate/ssh": ["conn_web1", "conn_db"] },
    });
  });

  // The name inside `input` belongs to the AGENT, not to us: an agent whose own
  // input schema declares a `connection_overrides` property must stay launchable
  // and get that property through untouched, whatever the top-level argument says.
  it("forwards the top-level connection_overrides and leaves input's own property alone", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "inline",
        manifest: { name: "tmp" },
        prompt: "do it",
        connection_overrides: { "@appstrate/gmail": ["conn_top"] },
        // An agent whose input schema happens to declare a property with this
        // name: it is data for the run, never a source for the top-level field.
        input: { connection_overrides: { "@appstrate/gmail": "conn_nested" } },
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(true);
    expect(captured()?.body).toMatchObject({
      connection_overrides: { "@appstrate/gmail": ["conn_top"] },
      input: { connection_overrides: { "@appstrate/gmail": "conn_nested" } },
    });
  });

  it("launches an agent whose input declares its own connection_overrides property", async () => {
    const { fetchImpl, captured } = captureLaunch();

    const result = await launchStartRun(
      {
        kind: "agent",
        scope: "@acme",
        name: "writer",
        input: { connection_overrides: { "@appstrate/gmail": "conn_abc" } },
      },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result.ok).toBe(true);
    // Verbatim, and nothing synthesised at top level from it.
    expect(captured()?.body).toMatchObject({
      input: { connection_overrides: { "@appstrate/gmail": "conn_abc" } },
    });
    expect(Object.keys(captured()?.body as Record<string, unknown>)).not.toContain(
      "connection_overrides",
    );
  });

  it("sends the connect-offer opt-in on the LAUNCH only, never on the poll", async () => {
    const seen: Array<{ method: string; header: string | null }> = [];
    const responses = [
      jsonResponse({ id: "run_1", status: "pending" }),
      jsonResponse({ id: "run_1", status: "success" }),
    ];
    const fetchImpl = fakeFetch(async (_input, init) => {
      seen.push({
        method: init?.method ?? "GET",
        header: new Headers(init?.headers).get(RUN_CONNECT_OFFERS_HEADER),
      });
      const res = responses.shift();
      if (!res) throw new Error("unexpected fetch");
      return res;
    });

    for await (const _step of startRunSteps(
      { kind: "agent", scope: "@acme", name: "writer" },
      {
        origin: "https://test.local",
        headers: { authorization: "Bearer tok" },
        fetch: fetchImpl,
        connectOffers: true,
      },
    )) {
      // Drained for the effect on `seen`.
    }

    expect(seen).toEqual([
      { method: "POST", header: "1" },
      // The poll can only ever answer 200/404 — a connect link on it would be a
      // capability minted for nothing, so the opt-in must not survive here.
      { method: "GET", header: null },
    ]);
  });

  it("omits the connect-offer opt-in when the caller does not ask for it", async () => {
    let header: string | null | undefined;
    const fetchImpl = fakeFetch(async (_input, init) => {
      header = new Headers(init?.headers).get(RUN_CONNECT_OFFERS_HEADER);
      return jsonResponse({ id: "run_1", status: "pending" });
    });

    await launchStartRun(
      { kind: "agent", scope: "@acme", name: "writer" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(header).toBeNull();
  });

  it("exposes the launch HTTP status on success", async () => {
    const fetchImpl = fakeFetch(async () => jsonResponse({ id: "run_1", status: "pending" }, 201));

    const result = await launchStartRun(
      { kind: "inline", manifest: { name: "tmp" }, prompt: "do it" },
      { origin: "https://test.local", headers: {}, fetch: fetchImpl },
    );

    expect(result).toMatchObject({ ok: true, launchStatus: 201 });
  });
});

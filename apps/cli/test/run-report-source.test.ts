// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `startReportSession` body assembly — asserts that the
 * CLI posts the correct discriminated `source` shape to
 * `POST /api/runs/remote` for each `ReportSource` variant.
 *
 * The behavioural contract under test:
 *   - `inline`   → `{ kind: "inline", manifest, prompt }` extracted from
 *                  the bundle bytes.
 *   - `registry` → `{ kind: "registry", packageId, source, spec?, integrity? }`
 *                  with no manifest/prompt — server reads its own copy.
 *
 * Stubs `fetch` for this module via `globalThis.fetch` (the report module
 * doesn't accept a fetchImpl injection — that's a deliberate boundary
 * choice, since the runtime fetch is part of the platform contract).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  ReportStartError,
  startReportSession,
  type ReportSession,
  type ReportSource,
} from "../src/commands/run/report.ts";
import { announceLaunch } from "../src/commands/run/launch-warnings.ts";
import {
  _resolveReportSessionForTesting as resolveReportSession,
  type RunCommandOptions,
} from "../src/commands/run.ts";
import { CLI_VERSION } from "../src/lib/version.ts";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "@appstrate/afps-runtime/events";
import type { LocalResolverInputs } from "../src/commands/run/resolver.ts";

const REPORT_CTX = {
  instance: "https://app.example.com",
  bearerToken: "ask_test",
  spaceId: "spc_1",
  orgId: "org_1",
};

const SNAPSHOT = {
  os: "darwin arm64",
  cliVersion: "0.0.0-test",
  bundle: { name: "@scope/agent", version: "1.0.0" },
};

const REPORT_OPTIONS = { mode: "true", fallback: "abort", input: {} } as const;

const SUCCESS_BODY = {
  id: "run_test_1234567890",
  url: "https://app.example.com/api/runs/run_test/events",
  finalize_url: "https://app.example.com/api/runs/run_test/events/finalize",
  mcp_url: "https://app.example.com/api/runs/run_test/mcp",
  heartbeat_url: "https://app.example.com/api/runs/run_test/events/heartbeat",
  secret: "ZWZmZWN0aXZlbHkgYW55dGhpbmc=",
  expiresAt: "2099-01-01T00:00:00Z",
};

function makeBundle(): Bundle {
  // Minimal Bundle fixture — only what `extractBundleManifest` /
  // `extractBundlePrompt` read on the inline path. Other code paths in
  // `startReportSession` ignore everything else.
  const manifest = {
    name: "@scope/agent",
    version: "1.0.0",
    type: "agent",
    schema_version: "0.1",
    display_name: "Test Agent",
    dependencies: { skills: {}, integrations: {} },
  };
  const files = new Map<string, Uint8Array>([["prompt.md", new TextEncoder().encode("Hello.")]]);
  const root = "@scope/agent@1.0.0";
  return {
    version: "1.0",
    root,
    integrity: "sha256-test",
    packages: new Map([[root, { identity: root, manifest, files, integrity: "" }]]),
  } as unknown as Bundle;
}

interface CapturedCall {
  url: string;
  body: Record<string, unknown>;
  headers: Headers;
}

function installStubFetch(responder: (call: CapturedCall) => Response): {
  calls: CapturedCall[];
  restore: () => void;
} {
  const calls: CapturedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const raw = init?.body ?? "{}";
    const body = JSON.parse(typeof raw === "string" ? raw : "{}") as Record<string, unknown>;
    const call: CapturedCall = { url, body, headers: new Headers(init?.headers) };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function ok(body: Record<string, unknown> = SUCCESS_BODY): Response {
  return new Response(JSON.stringify(body), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

describe("startReportSession — source discrimination", () => {
  let stub: ReturnType<typeof installStubFetch>;

  beforeEach(() => {
    stub = installStubFetch(() => ok());
  });

  afterEach(() => stub.restore());

  it("uses the announced service addresses on a rewritten same-origin gateway", async () => {
    stub.restore();
    stub = installStubFetch(() =>
      ok({
        ...SUCCESS_BODY,
        url: "https://app.example.com/custom/log",
        mcp_url: "https://app.example.com/gateway/reports/tools",
        heartbeat_url: "https://app.example.com/gateway/reports/pulse",
      }),
    );
    const session = await startReportSession(
      { kind: "inline", bundle: makeBundle() },
      REPORT_CTX,
      REPORT_OPTIONS,
      SNAPSHOT,
    );
    expect(session?.mcpUrl).toBe("https://app.example.com/gateway/reports/tools");
    expect(session?.heartbeatUrl).toBe("https://app.example.com/gateway/reports/pulse");
  });

  for (const [field, endpoint] of [
    ["url", "events"],
    ["finalize_url", "finalize"],
    ["mcp_url", "mcp"],
    ["heartbeat_url", "heartbeat"],
  ] as const) {
    it(`refuses a registration whose ${field} leaves the selected instance`, async () => {
      stub.restore();
      stub = installStubFetch(() =>
        ok({ ...SUCCESS_BODY, [field]: "https://other.example.org/sink" }),
      );
      const resolve = (reportFallback: "console" | "abort") =>
        resolveReportSession(
          { bundle: "./agent.afps", report: "true", reportFallback, json: true },
          makeBundle(),
          { kind: "path", path: "./agent.afps", label: "./agent.afps" },
          REPORT_CTX,
          {},
        );
      await expect(resolve("abort")).rejects.toThrow(
        `Invalid ${endpoint} service URL for this run origin
    Check that the server's APP_URL and your CLI instance use the same scheme, hostname and port (https://app.example.com).`,
      );
      expect(await resolve("console")).toBeNull();
      expect(stub.calls.map(({ url }) => url)).toEqual(
        Array(2).fill(REPORT_CTX.instance + "/api/runs/remote"),
      );
    });
  }

  for (const [field, endpoint] of [
    ["mcp_url", "mcp"],
    ["heartbeat_url", "heartbeat"],
  ] as const) {
    it(`refuses a registration that announces no ${field}`, async () => {
      stub.restore();
      stub = installStubFetch(() => ok({ ...SUCCESS_BODY, [field]: undefined }));
      await expect(
        startReportSession(
          { kind: "inline", bundle: makeBundle() },
          REPORT_CTX,
          REPORT_OPTIONS,
          SNAPSHOT,
        ),
      ).rejects.toThrow(`Invalid ${endpoint} service URL`);
    });
  }

  it("records the CLI's own version on the run", async () => {
    await resolveReportSession(
      { bundle: "./agent.afps", report: "true", json: true },
      makeBundle(),
      { kind: "path", path: "./agent.afps", label: "./agent.afps" },
      REPORT_CTX,
      {},
    );
    expect(stub.calls[0]!.body.contextSnapshot).toMatchObject({ cliVersion: CLI_VERSION });
  });

  it("sends the caller's input, which the instance resolves and validates", async () => {
    const input = { request: "A quote for 12 units", note: null };
    for (const bundleSource of [
      { kind: "path", path: "./agent.afps", label: "./agent.afps" },
      {
        kind: "bytes",
        bytes: new Uint8Array(),
        label: "@scope/agent",
        packageId: "@scope/agent",
        version: "1.0.0",
        registryStage: "published",
        spec: undefined,
        integrity: "sha256-bundle-hash",
      },
    ] as const) {
      await resolveReportSession(
        { bundle: bundleSource.label, report: "true", json: true },
        makeBundle(),
        bundleSource,
        REPORT_CTX,
        input,
      );
    }
    expect(stub.calls.map(({ body }) => (body.source as { kind: string }).kind)).toEqual([
      "inline",
      "registry",
    ]);
    expect(stub.calls.map(({ body }) => body.input)).toEqual([input, input]);
  });

  it("sends the message beside the input, and no key without one", async () => {
    for (const message of ["  Sort my inbox.\n", undefined]) {
      await resolveReportSession(
        { bundle: "./agent.afps", report: "true", json: true, message },
        makeBundle(),
        { kind: "path", path: "./agent.afps", label: "./agent.afps" },
        REPORT_CTX,
        {},
      );
    }
    expect(stub.calls[0]!.body.message).toEqual({ text: "  Sort my inbox.\n" });
    expect(stub.calls[1]!.body).not.toHaveProperty("message");
  });

  it("states the runner protocol it speaks on the launch", async () => {
    await startReportSession(
      { kind: "inline", bundle: makeBundle() },
      REPORT_CTX,
      REPORT_OPTIONS,
      SNAPSHOT,
    );
    expect(stub.calls[0]!.headers.get(RUNNER_PROTOCOL_HEADER)).toBe(RUNNER_PROTOCOL_VERSION);
  });

  it("posts kind: inline with manifest+prompt for path-mode bundles", async () => {
    const reportSource: ReportSource = { kind: "inline", bundle: makeBundle() };
    await startReportSession(reportSource, REPORT_CTX, REPORT_OPTIONS, SNAPSHOT);

    expect(stub.calls).toHaveLength(1);
    const src = (
      stub.calls[0]!.body as { source: { kind: string; manifest?: unknown; prompt?: string } }
    ).source;
    expect(src.kind).toBe("inline");
    expect(src.manifest).toBeDefined();
    expect(src.prompt).toBe("Hello.");
  });

  it("posts kind: registry with packageId+stage for id-mode bundles (no manifest leak)", async () => {
    const reportSource: ReportSource = {
      kind: "registry",
      bundle: makeBundle(),
      packageId: "@scope/agent",
      stage: "published",
      spec: "1.0.0",
      integrity: "sha256-bundle-hash",
    };
    await startReportSession(reportSource, REPORT_CTX, REPORT_OPTIONS, SNAPSHOT);

    expect(stub.calls).toHaveLength(1);
    const src = (
      stub.calls[0]!.body as {
        source: {
          kind: string;
          packageId: string;
          stage: string;
          spec?: string;
          integrity?: string;
          manifest?: unknown;
          prompt?: unknown;
        };
      }
    ).source;
    expect(src.kind).toBe("registry");
    expect(src.packageId).toBe("@scope/agent");
    expect(src.stage).toBe("published");
    expect(src.spec).toBe("1.0.0");
    expect(src.integrity).toBe("sha256-bundle-hash");
    // Critical: registry path must NOT leak the bundle's manifest/prompt
    // — that's the whole point of declaring by id.
    expect(src.manifest).toBeUndefined();
    expect(src.prompt).toBeUndefined();
  });

  it("sends --connection picks as connection_overrides, and no key without them", async () => {
    const reportSource: ReportSource = { kind: "inline", bundle: makeBundle() };
    const connectionOverrides = { "@appstrate/clickup": ["11111111-1111-4111-8111-111111111111"] };
    await startReportSession(
      reportSource,
      REPORT_CTX,
      { ...REPORT_OPTIONS, connectionOverrides },
      SNAPSHOT,
    );
    await startReportSession(reportSource, REPORT_CTX, REPORT_OPTIONS, SNAPSHOT);

    expect(stub.calls[0]!.body.connection_overrides).toEqual(connectionOverrides);
    expect("connection_overrides" in stub.calls[1]!.body).toBe(false);
  });

  it("omits spec on draft registry sources", async () => {
    const reportSource: ReportSource = {
      kind: "registry",
      bundle: makeBundle(),
      packageId: "@scope/agent",
      stage: "draft",
    };
    await startReportSession(reportSource, REPORT_CTX, REPORT_OPTIONS, SNAPSHOT);

    const src = stub.calls[0]!.body.source as { stage: string; spec?: string };
    expect(src.stage).toBe("draft");
    expect(src.spec).toBeUndefined();
  });
});

// #1830: a non-required integration with nothing to bind starts the run and
// comes back as a warning; a refused registration reads as its items.
describe("startReportSession — integration readiness", () => {
  const SOURCE: ReportSource = { kind: "inline", bundle: makeBundle() };
  const WARNING = {
    field: "integrations.@appstrate/gmail",
    code: "not_connected" as const,
    message: "Integration '@appstrate/gmail' is not connected",
  };
  let stub: ReturnType<typeof installStubFetch>;

  afterEach(() => stub.restore());

  it("returns the registration's warnings", async () => {
    stub = installStubFetch(() => ok({ ...SUCCESS_BODY, warnings: [WARNING] }));
    const session = await startReportSession(SOURCE, REPORT_CTX, REPORT_OPTIONS, SNAPSHOT);
    expect(session.warnings).toEqual([WARNING]);
  });

  /** What `appstrate run --report` prints for this session, per stream. */
  function announce(session: ReportSession | null, json: boolean) {
    const out = { stdout: "", stderr: "" };
    announceLaunch({
      type: "appstrate.report.started",
      json,
      bundleLabel: "@scope/agent@1.0.0",
      instance: REPORT_CTX.instance,
      run: session,
      writeStdout: (chunk) => (out.stdout += chunk),
      writeStderr: (chunk) => (out.stderr += chunk),
    });
    return out;
  }

  const session = () => startReportSession(SOURCE, REPORT_CTX, REPORT_OPTIONS, SNAPSHOT);

  it("announces the run with its warnings under --json", async () => {
    stub = installStubFetch(() => ok({ ...SUCCESS_BODY, warnings: [WARNING] }));
    const out = announce(await session(), true);
    expect(out.stderr).toBe("");
    expect(out.stdout.endsWith("\n")).toBe(true);
    expect(JSON.parse(out.stdout)).toEqual({
      type: "appstrate.report.started",
      runId: SUCCESS_BODY.id,
      instance: REPORT_CTX.instance,
      warnings: [WARNING],
    });
  });

  it("announces the run without a warnings key when there are none", async () => {
    stub = installStubFetch(() => ok());
    const out = announce(await session(), true);
    expect(JSON.parse(out.stdout)).toEqual({
      type: "appstrate.report.started",
      runId: SUCCESS_BODY.id,
      instance: REPORT_CTX.instance,
    });
  });

  it("prints one ⚠ line per warning after the preamble in human mode", async () => {
    stub = installStubFetch(() => ok({ ...SUCCESS_BODY, warnings: [WARNING] }));
    const out = announce(await session(), false);
    expect(out.stdout).toBe("");
    expect(out.stderr).toBe(
      `→ running @scope/agent@1.0.0 (reporting to ${REPORT_CTX.instance} as ${SUCCESS_BODY.id})\n` +
        "⚠ @appstrate/gmail: Integration '@appstrate/gmail' is not connected (not_connected)\n",
    );
  });

  it("names the layer that chose no connection, and keeps codes and sources it does not know", async () => {
    const chosenNone = {
      field: "integrations.@appstrate/notion",
      code: "integration_unbound" as const,
      source: "member_pin" as const,
      message: "Integration '@appstrate/notion' is bound to no connection by your pin",
    };
    const newer = { field: "integrations.@appstrate/slack", code: "newer_code", source: "newer" };
    const runLevel = { code: "not_connected", message: "no field" };
    const malformed = ["not an item", { field: "integrations.x" }, { code: "c", source: 1 }];
    stub = installStubFetch(() =>
      ok({ ...SUCCESS_BODY, warnings: [WARNING, chosenNone, newer, runLevel, ...malformed] }),
    );
    const live = await session();
    expect(live.warnings).toEqual([WARNING, chosenNone, newer, runLevel]);
    const { stderr } = announce(live, false);
    expect(stderr).toContain(
      "⚠ @appstrate/notion: Integration '@appstrate/notion' is bound to no connection by your pin (integration_unbound via member_pin)\n",
    );
    expect(stderr).toContain("⚠ @appstrate/slack: newer_code (newer_code via newer)\n");
    expect(stderr).toContain("⚠ run: no field (not_connected)\n");
  });

  it("announces nothing on stdout for an unreported local run under --json", () => {
    stub = installStubFetch(() => ok());
    expect(announce(null, true)).toEqual({ stdout: "", stderr: "" });
    expect(announce(null, false).stderr).toBe("→ running @scope/agent@1.0.0\n");
  });

  it("summarises a 409 missing_integration_connection by item", async () => {
    stub = installStubFetch(
      () =>
        new Response(
          JSON.stringify({
            status: 409,
            code: "missing_integration_connection",
            errors: [
              { ...WARNING, code: "required_integration_unbound" },
              { field: "integrations.@appstrate/clickup", code: "must_choose_connection" },
            ],
          }),
          { status: 409, headers: { "Content-Type": "application/problem+json" } },
        ),
    );
    const err = await startReportSession(SOURCE, REPORT_CTX, REPORT_OPTIONS, SNAPSHOT).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ReportStartError);
    expect((err as ReportStartError).responseSnippet).toBe(
      "@appstrate/gmail: Integration '@appstrate/gmail' is not connected (required_integration_unbound)" +
        "\n    @appstrate/clickup: must_choose_connection (must_choose_connection)",
    );
  });

  it("says any other refusal in its own words, with its code", async () => {
    stub = installStubFetch(() =>
      Response.json(
        {
          status: 409,
          code: "assistant_not_launchable_here",
          detail: "A personal assistant runs on the platform alone.",
        },
        { status: 409 },
      ),
    );
    const err = await session().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReportStartError);
    expect((err as ReportStartError).responseSnippet).toBe(
      "A personal assistant runs on the platform alone. (assistant_not_launchable_here)",
    );
  });

  it("summarises a refusal body longer than the raw-display cut", async () => {
    const body = JSON.stringify({
      type: "https://docs.appstrate.dev/errors/missing-integration-connection",
      title: "Missing integration connection",
      status: 409,
      detail: "The run cannot start: 2 integrations have no usable connection.",
      instance: "/api/runs/remote",
      code: "missing_integration_connection",
      request_id: "req_0123456789abcdef0123456789abcdef",
      errors: [
        {
          field: "integrations.@appstrate/gmail",
          code: "required_integration_unbound",
          message: "Integration '@appstrate/gmail' is required and bound to no connection",
          auth_key: "oauth",
          required_scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          connect_url: "https://app.example.com/connect/cnx_offer_0123456789abcdef0123456789",
        },
        {
          field: "integrations.@appstrate/clickup",
          code: "must_choose_connection",
          message: "Integration '@appstrate/clickup' has 2 usable connections; choose one",
        },
      ],
    });
    expect(body.length).toBeGreaterThan(512);
    stub = installStubFetch(
      () =>
        new Response(body, {
          status: 409,
          headers: { "Content-Type": "application/problem+json" },
        }),
    );
    const err = await session().catch((e: unknown) => e);
    expect((err as ReportStartError).responseSnippet).toBe(
      "@appstrate/gmail: Integration '@appstrate/gmail' is required and bound to no connection (required_integration_unbound)" +
        "\n    @appstrate/clickup: Integration '@appstrate/clickup' has 2 usable connections; choose one (must_choose_connection)",
    );
  });

  it("cuts a long non-refusal body for raw display", async () => {
    stub = installStubFetch(() => new Response("x".repeat(600), { status: 500 }));
    const err = await session().catch((e: unknown) => e);
    expect((err as ReportStartError).responseSnippet).toBe(`${"x".repeat(512)}…`);
  });
});

// `--connection` names a connection for the run the instance registers. Unregistered, the
// run's credential-proxy calls are made outside a run, where nothing carries the pick: refused.
describe("resolveReportSession — --connection needs a registered run", () => {
  const CONNECTION = { "@appstrate/clickup": ["11111111-1111-4111-8111-111111111111"] };
  const REFUSAL =
    "--connection names a connection for the run registered on the instance, and no run is registered";
  let stub: ReturnType<typeof installStubFetch>;

  afterEach(() => stub.restore());

  /** `--json` keeps the fallback warnings off the test's stderr. */
  function resolve(
    over: Partial<RunCommandOptions>,
    context: typeof REPORT_CTX | LocalResolverInputs | null,
  ) {
    return resolveReportSession(
      { bundle: "./agent.afps", json: true, ...over },
      makeBundle(),
      { kind: "path", path: "./agent.afps", label: "./agent.afps" },
      context,
      {},
    );
  }

  it("refuses it with --report=false", async () => {
    stub = installStubFetch(() => ok());
    await expect(
      resolve({ report: "false", connectionOverrides: CONNECTION }, REPORT_CTX),
    ).rejects.toThrow(REFUSAL);
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses it when no profile or API key gives a run to register (auto)", async () => {
    stub = installStubFetch(() => ok());
    await expect(resolve({ connectionOverrides: CONNECTION }, null)).rejects.toThrow(REFUSAL);
  });

  it("refuses it when --report=true has no profile and falls back to console, with the cause", async () => {
    stub = installStubFetch(() => ok());
    const err = await resolve(
      { report: "true", reportFallback: "console", connectionOverrides: CONNECTION },
      null,
    ).catch((e: unknown) => e);
    expect((err as Error).message).toBe(REFUSAL);
    expect((err as Error & { hint: string }).hint).toBe(
      "Cause: --report=true requires an Appstrate profile or API key",
    );
  });

  // `--json` prints no fallback warning: the refusal is where the caller reads why.
  it("refuses it when the registration fails and falls back to console, with the failure", async () => {
    stub = installStubFetch(
      () =>
        new Response(
          JSON.stringify({
            code: "missing_integration_connection",
            errors: [
              {
                field: "integrations.@appstrate/clickup",
                code: "override_connection_unavailable",
                message: "Connection named for '@appstrate/clickup' is not available",
              },
            ],
          }),
          { status: 409, headers: { "Content-Type": "application/problem+json" } },
        ),
    );
    const err = await resolve(
      { reportFallback: "console", connectionOverrides: CONNECTION },
      REPORT_CTX,
    ).catch((e: unknown) => e);
    expect((err as Error).message).toBe(REFUSAL);
    expect((err as Error & { hint: string }).hint).toBe(
      "Cause: POST /api/runs/remote failed with HTTP 409" +
        "\n    @appstrate/clickup: Connection named for '@appstrate/clickup' is not available (override_connection_unavailable)",
    );
    expect(stub.calls).toHaveLength(1);
  });

  // `--integrations none|local` resolves no connection on the instance, so the caller's
  // profile is no cause: the refusal names the integrations mode instead.
  for (const [mode, context] of [
    ["none", null],
    ["local", { credsFilePath: "./creds.json" }],
  ] as const) {
    it(`names --integrations ${mode} as the cause, not the reporting hint`, async () => {
      stub = installStubFetch(() => ok());
      const err = await resolve(
        { integrations: mode, connectionOverrides: CONNECTION },
        context,
      ).catch((e: unknown) => e);
      expect((err as Error).message).toBe(REFUSAL);
      expect((err as Error & { hint: string }).hint).toBe(
        `Cause: --integrations ${mode} resolves no connection on the instance, so --connection has nothing to name. Drop --integrations or drop --connection.`,
      );
      expect(stub.calls).toHaveLength(0);
    });
  }

  it("registers the run with the connection it names", async () => {
    stub = installStubFetch(() => ok());
    const session = await resolve({ connectionOverrides: CONNECTION }, REPORT_CTX);
    expect(session?.runId).toBe(SUCCESS_BODY.id);
    expect(stub.calls[0]!.body.connection_overrides).toEqual(CONNECTION);
  });

  it("still falls back to a console-only run when no connection is named", async () => {
    stub = installStubFetch(() => new Response("upstream down", { status: 503 }));
    expect(await resolve({ reportFallback: "console" }, REPORT_CTX)).toBeNull();
  });
});

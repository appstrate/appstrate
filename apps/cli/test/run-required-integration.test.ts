// SPDX-License-Identifier: Apache-2.0

/**
 * A local run whose agent marks an integration `required` stops when that integration cannot be
 * used, as a run the platform hosts does: its model is never asked. Without one it does not
 * require, the run goes on, and both the person and the agent are told. The first part drives the
 * real `src/cli.ts` in a child, against a fake instance that registers the run and serves its model.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import path from "node:path";
import {
  readBundleFromBuffer,
  UNAVAILABLE_INTEGRATION_REASONS,
} from "@appstrate/afps-runtime/bundle";
import {
  requireIntegrations,
  unsupportedIntegrations,
} from "../src/commands/run/required-integrations.ts";
import { formatError } from "../src/lib/ui.ts";
import { agentBundle, runLocalBundle } from "./helpers/local-run.ts";

const DOCS = "@acme/docs";
const NOT_STARTED = `Required integration '${DOCS}' failed to start`;

/** An agent of one integration, whose manifest `integration` completes. */
function docsAgent(
  config: Record<string, unknown>,
  integration: Record<string, unknown>,
): Uint8Array {
  return agentBundle(
    {
      name: "@acme/reader",
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "Reader",
      dependencies: { integrations: { [DOCS]: "^1.0.0" } },
      integrations_configuration: { [DOCS]: config },
    },
    "List the open documents.",
    [
      {
        type: "integration",
        schema_version: "0.1",
        display_name: "Docs",
        ...integration,
        name: DOCS,
        version: "1.0.0",
      },
    ],
  );
}

const remote = (url: string) => ({
  source: { kind: "remote", remote: { url, transport: "streamable-http" } },
  tools_policy: { search: {} },
});
const LOCAL = {
  source: {
    kind: "local",
    server: {
      type: "node",
      entry_point: "server/index.ts",
      mcp_config: { command: "bun", args: ["server/index.ts"] },
      tools: [{ name: "search", description: "Search the documents." }],
    },
  },
};
/** A credential, and the `api_call` it gives. */
const API_KEY = {
  auths: {
    main: {
      type: "api_key",
      authorized_uris: ["https://docs.example.com/**"],
      credentials: { schema: {} },
      delivery: { http: { in: "header", name: "X-Api-Key", value: "{$credential.api_key}" } },
    },
  },
  _meta: { "dev.appstrate/api": { auths: { main: {} } } },
};
const AUTHENTICATED = { ...remote("https://docs.example.com/mcp"), ...API_KEY };
const OPTIONAL_CONNECTION = {
  ...AUTHENTICATED,
  _meta: { ...API_KEY._meta, "dev.appstrate/connection": { requirement: "optional" } },
};

/** An address nothing listens on. */
function closedUrl(): string {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${probe.port}/mcp`;
  probe.stop(true);
  return url;
}

const PRESET = {
  id: "preset_1",
  label: "Test",
  apiShape: "anthropic-messages",
  enabled: true,
  is_default: true,
  needs_reconnection: false,
  source: "custom",
  providerId: "anthropic",
  pi_provider: null,
  pi_dialect: null,
  modelId: "claude-test",
  contextWindow: 200_000,
  maxTokens: 8_192,
  reasoning: false,
  input: ["text"],
  cost: null,
};

/** No server: its `api_call` is all it gives. */
const API_ONLY = { source: { kind: "none" }, ...API_KEY };

const occurrences = (text: string, part: string): number => text.split(part).length - 1;

describe("appstrate run --local — an integration the run cannot use", () => {
  let instance: ReturnType<typeof Bun.serve>;
  /** How many runs were registered on the instance, and how many times the model was asked. */
  let registered: number;
  let asked: number;
  /** The system prompt the model was last asked with. */
  let systemPrompt: string;
  /** What the instance warns of when it registers the run. */
  let warnings: Array<{ field: string; code: string; message: string }>;
  /** What the run was finalized with. */
  let finalized: Array<{ status?: string; error?: { message?: string } }>;

  beforeEach(() => {
    registered = 0;
    asked = 0;
    systemPrompt = "";
    warnings = [];
    finalized = [];
    instance = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const { pathname, origin } = new URL(req.url);
        if (pathname === "/api/models") return Response.json({ object: "list", data: [PRESET] });
        if (pathname === "/api/runs/remote") {
          registered += 1;
          const run = `${origin}/api/runs/run_1`;
          return Response.json({
            id: "run_1",
            url: `${run}/events`,
            finalize_url: `${run}/events/finalize`,
            mcp_url: `${run}/mcp`,
            heartbeat_url: `${run}/events/heartbeat`,
            secret: "run-secret",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            warnings,
          });
        }
        if (pathname.startsWith("/api/llm-proxy/")) {
          asked += 1;
          const { system } = (await req.json()) as { system: Array<{ text: string }> };
          systemPrompt = system.map(({ text }) => text).join("\n");
          return Response.json(
            { type: "error", error: { type: "invalid_request_error", message: "no model here" } },
            { status: 400 },
          );
        }
        // The model of a run that brings its own key: Gemini, whose SDK reads its address in the env.
        if (pathname.endsWith(":streamGenerateContent")) {
          asked += 1;
          const { systemInstruction } = (await req.json()) as {
            systemInstruction: { parts: Array<{ text: string }> };
          };
          systemPrompt = systemInstruction.parts.map(({ text }) => text).join("\n");
          return new Response(null, { status: 403 });
        }
        if (pathname.endsWith("/finalize")) finalized.push((await req.json()) as never);
        return Response.json({});
      },
    });
  });

  afterEach(() => {
    instance.stop(true);
  });

  const run = async (
    bundle: Uint8Array,
    args: readonly string[] = ["--model-source", "preset"],
    env: Record<string, string> = {},
  ) => {
    const ended = await runLocalBundle(bundle, { instance: instance.url.origin, args, env });
    return { printed: ended.stdout + ended.stderr, exitCode: ended.exitCode };
  };

  it("stops the run when its server is unreachable, before the model is asked", async () => {
    const bundle = docsAgent({ tools: ["search"], required: true }, remote(closedUrl()));

    const { printed, exitCode } = await run(bundle);

    expect(printed).toContain(NOT_STARTED);
    expect(exitCode).toBe(1);
    expect(asked).toBe(0);
    // The run's page on the instance says why, as for a run the platform hosts.
    expect(finalized).toEqual([
      expect.objectContaining({
        status: "failed",
        error: { message: expect.stringContaining(`${NOT_STARTED}: Unable to connect`) },
      }),
    ]);
  }, 30_000);

  it("goes on without it when the agent does not require it", async () => {
    const { printed } = await run(docsAgent({ tools: ["search"] }, remote(closedUrl())));

    expect(printed).toContain(`warn: integration ${DOCS} unavailable`);
    expect(asked).toBeGreaterThan(0);
    expect(systemPrompt).toContain(
      `- **${DOCS}**: ${UNAVAILABLE_INTEGRATION_REASONS.resolve_error}`,
    );
  }, 30_000);

  for (const { name, integration, reason } of [
    { name: "a local server", integration: LOCAL, reason: "local_server_not_runnable" },
    { name: "an authenticated server", integration: AUTHENTICATED, reason: "no_delivery" },
    {
      name: "a server whose connection is optional",
      integration: OPTIONAL_CONNECTION,
      reason: "unbound",
    },
  ] as const) {
    it(`refuses ${name}, which the CLI never serves, before registering a run`, async () => {
      const bundle = docsAgent({ tools: ["search"], required: true }, integration);

      const { printed, exitCode } = await run(bundle);

      expect(printed).toContain(`${NOT_STARTED}: ${UNAVAILABLE_INTEGRATION_REASONS[reason]}`);
      expect(printed).toContain("--remote");
      expect(exitCode).toBe(1);
      expect(registered).toBe(0);
      expect(asked).toBe(0);
    }, 30_000);

    it(`goes on without ${name} the agent does not require, and says so once`, async () => {
      const { printed } = await run(docsAgent({ tools: ["search"] }, integration));

      expect(registered).toBe(1);
      expect(asked).toBeGreaterThan(0);
      const why = UNAVAILABLE_INTEGRATION_REASONS[reason];
      expect(printed).toContain(`warn: integration ${DOCS} unavailable: ${why}\n  `);
      expect(printed).toContain("--remote");
      expect(occurrences(printed, `integration ${DOCS}`)).toBe(1);
      expect(systemPrompt).toContain(`- **${DOCS}**: ${why}\n`);
      expect(occurrences(systemPrompt, DOCS)).toBe(1);
      // What to do about it is the person's: the agent cannot run itself elsewhere.
      expect(systemPrompt).not.toContain("--remote");
    }, 30_000);

    it(`keeps the api_call of ${name}, and says its server's tools are missing`, async () => {
      const { printed } = await run(
        docsAgent({ tools: ["api_call", "search"] }, { ...API_KEY, ...integration }),
      );

      expect(printed).toContain("wired 1 integration api_call tool(s)");
      expect(printed).toContain(
        `warn: integration ${DOCS} partly unavailable, only its api_call works: ` +
          `${UNAVAILABLE_INTEGRATION_REASONS[reason]}\n  `,
      );
      // Available, and told of what it lacks where it is listed.
      expect(systemPrompt).not.toContain("## Unavailable Integrations");
      expect(systemPrompt).toMatch(
        new RegExp(`<name>${DOCS}</name>\\n    <missing_tools>[^<]+</missing_tools>`),
      );
    }, 30_000);
  }

  it("gives one reason, the instance's, for one it bound to no connection", async () => {
    warnings = [
      { field: `integrations.${DOCS}`, code: "not_connected", message: "No connection serves it" },
    ];
    const { printed } = await run(
      docsAgent({ tools: ["api_call", "search"] }, { ...LOCAL, ...API_KEY }),
    );

    expect(printed).toContain(`⚠ ${DOCS}: No connection serves it (not_connected)`);
    expect(printed).not.toContain(`warn: integration ${DOCS}`);
    expect(systemPrompt).toContain(`- **${DOCS}**: ${UNAVAILABLE_INTEGRATION_REASONS.unbound}`);
    expect(occurrences(systemPrompt, DOCS)).toBe(1);
  }, 30_000);

  for (const { name, tool, integration, reason } of [
    {
      name: "a local server",
      tool: "search",
      integration: LOCAL,
      reason: "local_server_not_runnable",
    },
    { name: "an api_call", tool: "api_call", integration: API_ONLY, reason: "not_active" },
  ] as const) {
    it(`runs without ${name} under --integrations none, and tells the agent alone`, async () => {
      const key = ["--model-source", "env", "--llm-api-key", "test-key"];
      const gemini = ["--model-api", "google-generative-ai", "--model", "gemini-test"];
      const { printed } = await run(
        docsAgent({ tools: [tool], required: true }, integration),
        ["--integrations", "none", ...key, ...gemini],
        { GOOGLE_GEMINI_BASE_URL: instance.url.origin },
      );

      expect(asked).toBeGreaterThan(0);
      // The caller chose it: neither refused nor warned about.
      expect(printed).not.toContain(NOT_STARTED);
      expect(printed).not.toContain(`integration ${DOCS}`);
      expect(systemPrompt).toContain(`- **${DOCS}**: ${UNAVAILABLE_INTEGRATION_REASONS[reason]}\n`);
      expect(occurrences(systemPrompt, DOCS)).toBe(1);
    }, 30_000);
  }
});

describe("what a local run serves of an integration", () => {
  const unsupported = (config: Record<string, unknown>, integration: Record<string, unknown>) =>
    unsupportedIntegrations(readBundleFromBuffer(docsAgent(config, integration))).map(
      ({ reason }) => reason,
    );
  const REASONS = UNAVAILABLE_INTEGRATION_REASONS;

  it("serves the api_call of an integration whose server it does not reach", () => {
    expect(unsupported({ tools: ["api_call"] }, { ...LOCAL, ...API_KEY })).toEqual([]);
    expect(unsupported({ tools: ["api_call"] }, AUTHENTICATED)).toEqual([]);
    expect(unsupported({ tools: ["api_call"] }, OPTIONAL_CONNECTION)).toEqual([]);
    expect(unsupported({ tools: ["api_call"] }, API_ONLY)).toEqual([]);
  });

  it("serves no api_call in a run that resolves no credential", () => {
    for (const integration of [{ ...LOCAL, ...API_KEY }, AUTHENTICATED, API_ONLY]) {
      const bundle = readBundleFromBuffer(docsAgent({ tools: ["api_call"] }, integration));
      expect(unsupportedIntegrations(bundle, { apiCalls: false })).toEqual([
        { id: DOCS, reason: REASONS.not_active },
      ]);
    }
  });

  it("does not serve a selection that names a tool of such a server beside its api_call", () => {
    expect(unsupported({ tools: ["api_call", "search"] }, AUTHENTICATED)).toEqual([
      REASONS.no_delivery,
    ]);
    expect(unsupported({ tools: ["api_call", "search"] }, { ...LOCAL, ...API_KEY })).toEqual([
      REASONS.local_server_not_runnable,
    ]);
    expect(unsupported({ tools: ["api_call", "search"] }, OPTIONAL_CONNECTION)).toEqual([
      REASONS.unbound,
    ]);
  });

  it("serves an unauthenticated remote server", () => {
    expect(unsupported({ tools: ["search"] }, remote("https://docs.example.com/mcp"))).toEqual([]);
  });

  it("serves the integration that gives the run its workspace", async () => {
    const sandbox = (await Bun.file(
      path.resolve(
        import.meta.dir,
        "../../../scripts/system-packages/integration-sandbox-1.0.2/manifest.json",
      ),
    ).json()) as Record<string, unknown>;
    expect(unsupported({}, sandbox)).toEqual([]);
  });

  it("does not serve an integration the agent selects no tool of, or none that exists", () => {
    expect(unsupported({ tools: [] }, remote("https://docs.example.com/mcp"))).toEqual([
      REASONS.no_tools_selected,
    ]);
    expect(unsupported({ tools: ["search"] }, API_ONLY)).toEqual([REASONS.resolve_error]);
  });

  it("names the integration and why, then what to do", () => {
    const bundle = readBundleFromBuffer(docsAgent({ tools: ["search"], required: true }, LOCAL));
    const refusal = (reason: string, detail?: string): string => {
      try {
        requireIntegrations(bundle, [{ id: DOCS, reason, ...(detail ? { detail } : {}) }]);
      } catch (err) {
        return formatError(err);
      }
      return "none";
    };
    expect(refusal(REASONS.unbound, "the run reports to no instance")).toBe(
      `${NOT_STARTED}: ${REASONS.unbound} — the run reports to no instance`,
    );
    expect(refusal(REASONS.remote_url_unrenderable)).toBe(
      `${NOT_STARTED}: ${REASONS.remote_url_unrenderable}`,
    );
    // "it failed to start" says nothing the sentence does not.
    expect(refusal(REASONS.resolve_error, "HTTP 503")).toBe(`${NOT_STARTED}: HTTP 503`);
  });
});

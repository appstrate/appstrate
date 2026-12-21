// SPDX-License-Identifier: Apache-2.0

/**
 * `{ns}__api_call` Pi bridge (the CLI path): a tool-level
 * `isError` result is a Pi tool error reported as `api_call.completed`, while
 * an execution throw is reported as `api_call.failed`. Only the api_call tools
 * the agent's effective selection names are exposed — the platform's rule.
 */

import { describe, it, expect } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { ApiCallFailureError } from "@appstrate/afps-runtime/errors";
import {
  makeApiCallTool,
  type ApiCallFn,
  type Tool as AfpsTool,
  type ToolResult,
} from "@appstrate/afps-runtime/resolvers";
import { buildApiCallExtensionFactory } from "../src/api-call-bridge.ts";
import { integrationOf, presentationOf } from "../src/tool-integration.ts";
import { makeBundlePackage, makeTestBundle } from "./helpers.ts";

const INTEGRATION = "@acme/api";

const integrationManifest = {
  schema_version: "0.1",
  type: "integration",
  source: { kind: "none" },
  _meta: { "dev.appstrate/api": { auths: { main: {} } } },
  auths: {
    main: {
      type: "api_key",
      authorized_uris: ["https://api.acme.com/**"],
      credentials: { schema: {} },
      delivery: {
        http: { in: "header", name: "X-Api-Key", value: "{$credential.api_key}" },
      },
    },
  },
};

function bundleWith(
  config: Record<string, unknown> | undefined,
  manifest: Record<string, unknown> = integrationManifest,
) {
  const root = makeBundlePackage(
    "@acme/agent",
    "1.0.0",
    "agent",
    {},
    {
      dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
      ...(config ? { integrations_configuration: { [INTEGRATION]: config } } : {}),
    },
  );
  const integration = makeBundlePackage(
    INTEGRATION,
    "1.0.0",
    "integration" as "agent",
    {},
    manifest,
  );
  return makeTestBundle(root, [integration]);
}

/** Names of the Pi tools the bridge registers for `bundle`, given one resolved tool per auth. */
async function registeredNames(bundle: ReturnType<typeof bundleWith>, resolved: string[]) {
  return (await registered(bundle, resolved)).map((t) => t.name);
}

/** The Pi tool definitions the bridge registers for `bundle`, given the resolved tool names. */
async function registered(bundle: ReturnType<typeof bundleWith>, resolved: string[]) {
  const { factories } = await buildApiCallExtensionFactory({
    bundle,
    integrationResolver: {
      resolve: async () =>
        resolved.map((name) => ({
          name,
          description: name,
          parameters: { type: "object" },
          execute: async () => ({ content: [] }),
        })),
    },
    runId: "run_test",
    workspace: "/tmp",
    emitEvent: () => {},
  });
  const definitions: Array<{ name: string }> = [];
  for (const factory of factories) {
    factory({ registerTool: (t: { name: string }) => definitions.push(t) } as never);
  }
  return definitions;
}

async function registerApiCall(execute: AfpsTool["execute"]) {
  return registerTool({
    name: "acme_api__api_call",
    description: "acme api_call",
    parameters: { type: "object" },
    execute,
  });
}

async function registerTool(tool: AfpsTool) {
  const events: Array<{ type: string; [k: string]: unknown }> = [];
  const {
    factories: [factory],
  } = await buildApiCallExtensionFactory({
    bundle: bundleWith({ tools: ["api_call"] }),
    integrationResolver: { resolve: async () => [tool] },
    runId: "run_test",
    workspace: "/tmp",
    emitEvent: (event) => events.push(event),
  });
  const registered: Array<{
    execute: (id: string, params: unknown) => Promise<unknown>;
    parameters: unknown;
  }> = [];
  factory!({ registerTool: (t: never) => registered.push(t) } as never);
  return {
    definition: registered[0]!,
    execute: registered[0]!.execute,
    parameters: registered[0]!.parameters,
    events,
  };
}

const multiAuth = {
  ...integrationManifest,
  _meta: { "dev.appstrate/api": { auths: { main: {}, backup: {} } } },
  auths: { main: integrationManifest.auths.main, backup: integrationManifest.auths.main },
};

describe("buildApiCallExtensionFactory", () => {
  it("records the integration and the api_call tool's name within it", async () => {
    const { definition } = await registerApiCall(async () => ({ content: [] }));
    expect(integrationOf(definition)).toEqual({ id: INTEGRATION, tool: "api_call" });
  });

  it("announces the method enum the resolver's tool carries", async () => {
    const enumOf = (parameters: unknown) =>
      (parameters as { properties: { method: { enum: string[] } } }).properties.method.enum;
    const { factories } = await buildApiCallExtensionFactory({
      bundle: bundleWith({ tools: ["api_call"] }),
      integrationResolver: {
        resolve: async () => [
          {
            name: "acme_api__api_call",
            description: "acme api_call",
            parameters: { properties: { method: { type: "string", enum: ["HEAD"] } } },
            execute: async () => ({ content: [] }),
          },
        ],
      },
      runId: "run_test",
      workspace: "/tmp",
      emitEvent: () => {},
    });
    const definitions: Array<{ parameters: unknown }> = [];
    factories[0]!({ registerTool: (t: never) => definitions.push(t) } as never);
    expect(enumOf(definitions[0]!.parameters)).toEqual(["HEAD"]);
  });

  it("presents each call as a proxied request of its integration, GET by default", async () => {
    const { definition } = await registerApiCall(async () => ({ content: [] }));
    const subject = { kind: "integration" as const, id: INTEGRATION };
    expect(presentationOf(definition, { method: "post", target: "https://x" })).toEqual({
      call: "proxied_request",
      method: "POST",
      subject,
    });
    expect(presentationOf(definition, { target: "https://x" })).toEqual({
      call: "proxied_request",
      method: "GET",
      subject,
    });
  });

  it("throws an `isError` result as a Pi tool error, reported as completed", async () => {
    const { execute, events } = await registerApiCall(async (): Promise<ToolResult> => ({
      content: [{ type: "text", text: '{"status":404}' }],
      isError: true,
    }));

    await expect(execute("call-1", { target: "https://api.acme.com/x" })).rejects.toThrow(
      '{"status":404}',
    );
    expect(events.map((e) => e.type)).toEqual(["api_call.called", "api_call.completed"]);
    expect(events[1]).toMatchObject({ isError: true });
  });

  it("returns a successful result", async () => {
    const { execute, events } = await registerApiCall(async (): Promise<ToolResult> => ({
      content: [{ type: "text", text: "ok" }],
    }));

    expect(await execute("call-1", { target: "https://api.acme.com/x" })).toEqual({
      content: [{ type: "text", text: "ok" }],
      details: undefined,
    });
    expect(events[1]).toMatchObject({ type: "api_call.completed", isError: false });
  });

  it("reports an execution throw as failed", async () => {
    const { execute, events } = await registerApiCall(async () => {
      throw new Error("socket closed");
    });

    await expect(execute("call-1", { target: "https://api.acme.com/x" })).rejects.toThrow(
      "socket closed",
    );
    expect(events.map((e) => e.type)).toEqual(["api_call.called", "api_call.failed"]);
    expect(events[1]!.code).toBeUndefined();
  });

  it("leads a coded failure with the sidecar's status line and reports its code", async () => {
    const { execute, events } = await registerApiCall(async () => {
      throw new ApiCallFailureError("blocked_target", "blocked network range");
    });

    const thrown = await execute("call-1", { target: "https://api.acme.com/x" }).catch(
      (e: unknown) => e,
    );
    expect((thrown as Error).message).toBe(
      "[api_call status=0 code=blocked_target]\nblocked network range",
    );
    expect(events[1]).toMatchObject({
      type: "api_call.failed",
      code: "blocked_target",
      error: "blocked network range",
    });
  });

  /** The tool a resolver of `@appstrate/afps-runtime` yields, as the bridge registers it. */
  const resolverTool = (call: ApiCallFn) =>
    registerTool(makeApiCallTool(call, { name: "acme_api__api_call", description: "acme" }));
  const ok: ApiCallFn = async () => ({
    status: 200,
    headers: {},
    body: { kind: "text", text: "ok" },
  });
  /** Pi validates arguments against `parameters` before `execute` ever runs. */
  const piAccepts = (parameters: unknown, args: Record<string, string>): boolean => {
    try {
      validateToolArguments({ name: "t", description: "", parameters } as never, {
        type: "toolCall",
        id: "1",
        name: "t",
        arguments: args,
      });
      return true;
    } catch {
      return false;
    }
  };

  it("publishes the schema the call is validated against: `method` is required", async () => {
    const { parameters, execute } = await resolverTool(ok);
    const args = { target: "https://api.acme.com/x" };
    expect((parameters as { required: string[] }).required.toSorted()).toEqual([
      "method",
      "target",
    ]);
    expect(piAccepts(parameters, args)).toBe(false);
    await expect(execute("call-1", args)).rejects.toThrow("Invalid api_call arguments: method");
    expect(piAccepts(parameters, { ...args, method: "GET" })).toBe(true);
  });

  it("reports one `api_call.called` per call", async () => {
    const { execute, events } = await resolverTool(ok);
    await execute("call-1", { method: "GET", target: "https://api.acme.com/x" });
    expect(events.map((e) => e.type)).toEqual(["api_call.called", "api_call.completed"]);
  });

  it("publishes a target schema Pi accepts for a {{field}} base URL (#1627)", async () => {
    const { parameters } = await resolverTool(ok);
    const accepts = (target: string) => piAccepts(parameters, { method: "GET", target });
    expect(accepts("https://api.acme.com/x")).toBe(true);
    expect(accepts("{{site_url}}/wp-json/x")).toBe(true);
    expect(accepts("{{webhook_url}}")).toBe(true);
    expect(accepts("not a url")).toBe(false);
    // A {{field}} after the scheme is a URL component, not a malformed URI.
    expect(accepts("https://share.garmin.com/feed/share/{{mapshare_id}}")).toBe(true);
    expect(accepts("https://api.acme.com/x?id={{id}}&k={{ key }}")).toBe(true);
    expect(accepts("https://{{tenant}}.acme.com/x")).toBe(true);
    expect(accepts("ftp://api.acme.com/x")).toBe(false);
    expect(accepts("javascript:alert(1)")).toBe(false);
    expect(accepts("https://")).toBe(false);
    expect(accepts("https://api.acme.com\\{{seg}}")).toBe(false);
  });

  it("exposes no api_call the agent did not select", async () => {
    expect(await registeredNames(bundleWith(undefined), ["acme_api__api_call"])).toEqual([]);
    expect(await registeredNames(bundleWith({ tools: [] }), ["acme_api__api_call"])).toEqual([]);
  });

  it("inherits the integration's default_tools when the agent selects nothing", async () => {
    const withDefault = { ...integrationManifest, default_tools: ["api_call"] };
    expect(
      await registeredNames(bundleWith(undefined, withDefault), ["acme_api__api_call"]),
    ).toEqual(["acme_api__api_call"]);
  });

  it("pairs each resolved tool with its own auth whatever the order the resolver returns", async () => {
    const definitions = await registered(
      bundleWith({ tools: ["api_call__main", "api_call__backup"] }, multiAuth),
      ["acme_api__api_call__backup", "acme_api__api_call__main"],
    );
    expect(definitions.map((d) => [d.name, integrationOf(d)])).toEqual([
      ["acme_api__api_call__backup", { id: INTEGRATION, tool: "api_call__backup" }],
      ["acme_api__api_call__main", { id: INTEGRATION, tool: "api_call__main" }],
    ]);
  });

  it("refuses a resolved tool no integration of the run declares", async () => {
    await expect(
      registered(bundleWith({ tools: ["api_call"] }), ["other__api_call"]),
    ).rejects.toThrow('"other__api_call"');
  });

  it("keeps only the selected auth's tool on a multi-auth integration", async () => {
    const multi = {
      ...integrationManifest,
      _meta: { "dev.appstrate/api": { auths: { main: {}, backup: {} } } },
      auths: { main: integrationManifest.auths.main, backup: integrationManifest.auths.main },
    };
    expect(
      await registeredNames(bundleWith({ tools: ["api_call__backup"] }, multi), [
        "acme_api__api_call__main",
        "acme_api__api_call__backup",
      ]),
    ).toEqual(["acme_api__api_call__backup"]);
  });
});

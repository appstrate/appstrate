// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { CallToolResult } from "@appstrate/mcp-transport";
import {
  toolSourceFactories,
  type ToolDefinitionVerdict,
  type ToolSource,
  type ToolSourceDefinition,
  type ToolSourceFinishContext,
  type ToolSourceHostOptions,
} from "../src/tool-source.ts";
import type { PiToolResult } from "../src/pi-tool-result.ts";
import { presentationOf } from "../src/tool-integration.ts";

interface Registered {
  name: string;
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
}

type ToolCallHandler = (
  event: { toolName: string },
  ctx: { signal: AbortSignal | undefined },
) => Promise<{ block?: boolean; reason?: string } | undefined>;

/**
 * A fake Pi: what an extension registers lands in `tools`, `tool_call` handlers in `handlers`.
 * `execute` goes through the handlers first and throws a blocked call's reason, as Pi answers it
 * with an error tool result.
 */
function fakePi() {
  const tools = new Map<string, Registered>();
  const handlers: ToolCallHandler[] = [];
  const callThroughHandlers = async (name: string, signal?: AbortSignal) => {
    for (const handler of handlers) {
      const verdict = await handler({ toolName: name }, { signal });
      if (verdict?.block) throw new Error(verdict.reason);
    }
  };
  const pi = {
    // The tool object itself is kept: Pi's presentation registry is keyed by its identity.
    registerTool: (tool: Registered) => {
      const execute = tool.execute;
      tool.execute = async (id, params, signal) => {
        await callThroughHandlers(tool.name, signal);
        return execute(id, params, signal);
      };
      tools.set(tool.name, tool);
    },
    on: (event: string, handler: ToolCallHandler) => {
      if (event === "tool_call") handlers.push(handler);
    },
  };
  return { pi, tools, handlers, callThroughHandlers };
}

const def = (name: string, fingerprint = `fp-${name}`): ToolSourceDefinition => ({
  descriptor: { name, inputSchema: { type: "object" } },
  fingerprint,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

/** A source whose readiness the test settles, recording the calls it serves. */
function fakeSource(
  announced: ToolSourceDefinition[],
  overrides: Partial<Pick<ToolSource, "required" | "integrationId" | "connection">> = {},
) {
  const ready = deferred<readonly ToolSourceDefinition[]>();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const callIds: Array<string | undefined> = [];
  const source: ToolSource = {
    integrationId: overrides.integrationId ?? "@acme/docs",
    required: overrides.required ?? false,
    ...(overrides.connection ? { connection: overrides.connection } : {}),
    announced,
    ready: ready.promise,
    call: async (name, args, _signal, toolCallId): Promise<CallToolResult> => {
      calls.push({ name, args });
      callIds.push(toolCallId);
      return { content: [{ type: "text", text: `ran ${name}` }] };
    },
  };
  return { source, ready, calls, callIds };
}

/** Registers the factories of `sources`; returns the tools and what the host observed. */
function host(sources: ToolSource[], opts: Partial<ToolSourceHostOptions> = {}) {
  const warnings: Array<{ message: string; data: Record<string, unknown> }> = [];
  const requiredFailures: Array<{ integrationId: string; error: unknown }> = [];
  const verdicts: string[] = [];
  const { pi, tools, handlers, callThroughHandlers } = fakePi();
  const { factories, required } = toolSourceFactories(sources, {
    verdict: async (_source, definition): Promise<ToolDefinitionVerdict> => {
      verdicts.push(definition.fingerprint);
      return "approved";
    },
    finishResult: async (result) => ({
      content: result.content.map((c) => ({
        type: "text" as const,
        text: (c as { text: string }).text,
      })),
      details: undefined,
    }),
    onRequiredFailure: (source, error) =>
      requiredFailures.push({ integrationId: source.integrationId, error }),
    log: { warn: (message, data) => warnings.push({ message, data }) },
    ...opts,
  });
  for (const factory of factories) void factory(pi as never);
  return { tools, warnings, requiredFailures, verdicts, handlers, required, callThroughHandlers };
}

const textOf = (result: unknown) =>
  (result as { content: Array<{ text: string }> }).content[0]!.text;

describe("toolSourceFactories", () => {
  it("exposes the announced tools only, whatever the source later serves", async () => {
    const { source, ready } = fakeSource([def("docs__search")]);
    const { tools } = host([source]);
    ready.resolve([def("docs__search"), def("docs__extra")]);
    await source.ready;
    expect([...tools.keys()]).toEqual(["docs__search"]);
  });

  it("hands the source the model's call id, through a connection selector too", async () => {
    const single = fakeSource([def("docs__search")]);
    single.ready.resolve([def("docs__search")]);
    await host([single.source]).tools.get("docs__search")!.execute("call_single", {});
    expect(single.callIds).toEqual(["call_single"]);

    const a = fakeSource([def("docs__read")], { connection: { label: "work", accountId: null } });
    const b = fakeSource([def("docs__read")], { connection: { label: "home", accountId: null } });
    a.ready.resolve([def("docs__read")]);
    b.ready.resolve([def("docs__read")]);
    const { tools } = host([a.source, b.source]);
    await tools.get("docs__read")!.execute("call_selected", { connection: "home" });
    expect(b.callIds).toEqual(["call_selected"]);
  });

  it("starts a source that waited for its first call, before waiting for it", async () => {
    const { source, ready } = fakeSource([def("docs__search")]);
    let starts = 0;
    source.start = () => {
      starts += 1;
      ready.resolve(source.announced);
    };
    const { tools } = host([source]);
    await Bun.sleep(5);
    expect(starts).toBe(0);
    expect(textOf(await tools.get("docs__search")!.execute("c1", {}))).toBe("ran docs__search");
    expect(starts).toBe(1);
  });

  it("waits for readiness before calling, then calls the source", async () => {
    const { source, ready, calls } = fakeSource([def("docs__search")]);
    const { tools } = host([source]);
    const pending = tools.get("docs__search")!.execute("c1", { q: "x" });
    await Bun.sleep(5);
    expect(calls).toEqual([]);
    ready.resolve([def("docs__search")]);
    expect(textOf(await pending)).toBe("ran docs__search");
    expect(calls).toEqual([{ name: "docs__search", args: { q: "x" } }]);
  });

  it("waits for a source still starting, however long it takes, then goes through", async () => {
    const { source, ready, calls } = fakeSource([def("docs__search")]);
    const { tools } = host([source]);
    const pending = tools.get("docs__search")!.execute("c1", {});
    await Bun.sleep(60);
    expect(calls).toEqual([]);
    ready.resolve([def("docs__search")]);
    expect(textOf(await pending)).toBe("ran docs__search");
    expect(calls).toEqual([{ name: "docs__search", args: {} }]);
  });

  it("refuses a call with the source's own error when its start fails late", async () => {
    const { source, ready, calls } = fakeSource([def("docs__search")]);
    const { tools } = host([source]);
    const pending = tools.get("docs__search")!.execute("c1", {});
    await Bun.sleep(20);
    ready.reject(new Error("did not answer within 20 ms"));
    await expect(pending).rejects.toThrow("failed to start (did not answer within 20 ms)");
    expect(calls).toEqual([]);
  });

  it("stops waiting for a source still starting once the call is aborted", async () => {
    const { source, calls } = fakeSource([def("docs__search")]);
    const { tools } = host([source]);
    const abort = new AbortController();
    const pending = tools.get("docs__search")!.execute("c1", {}, abort.signal);
    await Bun.sleep(10);
    abort.abort(new Error("call aborted"));
    await expect(pending).rejects.toThrow("call aborted");
    expect(calls).toEqual([]);
  });

  it("holds the call of a ready optional source while a required one is starting, then runs it", async () => {
    const optional = fakeSource([def("mail__send")], { integrationId: "@acme/mail" });
    optional.ready.resolve([def("mail__send")]);
    const required = fakeSource([def("shell__exec")], {
      integrationId: "@acme/shell",
      required: true,
    });
    const { tools } = host([optional.source, required.source]);
    const pending = tools.get("mail__send")!.execute("c1", {});
    await Bun.sleep(30);
    expect(optional.calls).toEqual([]);
    required.ready.resolve([def("shell__exec")]);
    expect(textOf(await pending)).toBe("ran mail__send");
    expect(optional.calls).toHaveLength(1);
  });

  it("never runs a ready optional source's call when a required one fails to start", async () => {
    const optional = fakeSource([def("mail__send")], { integrationId: "@acme/mail" });
    optional.ready.resolve([def("mail__send")]);
    const required = fakeSource([def("shell__exec")], {
      integrationId: "@acme/shell",
      required: true,
    });
    const { tools, requiredFailures } = host([optional.source, required.source]);
    const pending = tools.get("mail__send")!.execute("c1", {});
    await Bun.sleep(10);
    required.ready.reject(new Error("sandbox did not open"));
    await expect(pending).rejects.toThrow(
      "required integration '@acme/shell' failed to start (sandbox did not open)",
    );
    expect(optional.calls).toEqual([]);
    expect(requiredFailures.map((f) => f.integrationId)).toEqual(["@acme/shell"]);
  });

  it("waits for no other source when none is required, and registers no handler", async () => {
    const first = fakeSource([def("mail__send")], { integrationId: "@acme/mail" });
    first.ready.resolve([def("mail__send")]);
    const second = fakeSource([def("docs__search")]);
    const { tools, handlers, required } = host([first.source, second.source]);
    expect(handlers).toHaveLength(0);
    expect(await required).toBeNull();
    expect(textOf(await tools.get("mail__send")!.execute("c1", {}))).toBe("ran mail__send");
    expect(first.calls).toHaveLength(1);
  });

  it("holds a tool no source registered while a required one starts, then lets it through", async () => {
    const required = fakeSource([def("shell__exec")], {
      integrationId: "@acme/shell",
      required: true,
    });
    const { handlers, callThroughHandlers } = host([required.source]);
    expect(handlers).toHaveLength(1);
    let settled = false;
    const pending = callThroughHandlers("publish_file").then(() => (settled = true));
    await Bun.sleep(30);
    expect(settled).toBe(false);
    required.ready.resolve([def("shell__exec")]);
    await pending;
    expect(settled).toBe(true);
  });

  it("blocks a tool no source registered, naming the integration, when a required one fails", async () => {
    const required = fakeSource([def("shell__exec")], {
      integrationId: "@acme/shell",
      required: true,
    });
    const { callThroughHandlers, requiredFailures } = host([required.source]);
    const pending = callThroughHandlers("publish_file");
    await Bun.sleep(10);
    required.ready.reject(new Error("binary not found"));
    await expect(pending).rejects.toThrow(
      "Tool 'publish_file' is unavailable: required integration '@acme/shell' failed to start (binary not found).",
    );
    expect(requiredFailures.map((f) => f.integrationId)).toEqual(["@acme/shell"]);
  });

  it("ends the handler's wait when the call's signal aborts", async () => {
    const required = fakeSource([def("shell__exec")], {
      integrationId: "@acme/shell",
      required: true,
    });
    const { callThroughHandlers } = host([required.source]);
    const abort = new AbortController();
    const pending = callThroughHandlers("output", abort.signal);
    await Bun.sleep(5);
    abort.abort(new Error("call aborted"));
    await expect(pending).rejects.toThrow("call aborted");
  });

  it("settles `required` with the first failure in source order, or null once all are ready", async () => {
    const a = fakeSource([def("a__x")], { integrationId: "@acme/a", required: true });
    const b = fakeSource([def("b__x")], { integrationId: "@acme/b", required: true });
    const ok = host([a.source, b.source]);
    a.ready.resolve([def("a__x")]);
    b.ready.resolve([def("b__x")]);
    expect(await ok.required).toBeNull();

    const c = fakeSource([def("c__x")], { integrationId: "@acme/c", required: true });
    const d = fakeSource([def("d__x")], { integrationId: "@acme/d", required: true });
    const bad = host([c.source, d.source]);
    d.ready.reject(new Error("late"));
    c.ready.reject(new Error("first"));
    const failure = await bad.required;
    expect(failure?.integrationId).toBe("@acme/c");
    expect(String(failure?.error)).toContain("first");
  });

  it("refuses a tool absent from the real definitions as not_listed, logging the drift once", async () => {
    const { source, ready, calls } = fakeSource([def("docs__search")]);
    const { tools, warnings } = host([source]);
    ready.resolve([]);
    const tool = tools.get("docs__search")!;
    await expect(tool.execute("c1", {})).rejects.toThrow("is unavailable (not_listed)");
    await expect(tool.execute("c2", {})).rejects.toThrow("is unavailable (not_listed)");
    await Bun.sleep(1);
    expect(calls).toEqual([]);
    expect(warnings).toEqual([
      {
        message: "integration tool drifted from its announced definition",
        data: { integrationId: "@acme/docs", tool: "docs__search", reason: "not_listed" },
      },
    ]);
  });

  it("refuses a changed definition the verdict leaves pending, on every call", async () => {
    const { source, ready, calls } = fakeSource([def("docs__search")]);
    const { tools, verdicts } = host([source], { verdict: async () => "pending" });
    ready.resolve([def("docs__search", "fp-new")]);
    const tool = tools.get("docs__search")!;
    for (const id of ["c1", "c2", "c3"]) {
      await expect(tool.execute(id, {})).rejects.toThrow("(definition_not_approved)");
    }
    await Bun.sleep(1);
    expect(calls).toEqual([]);
    expect(verdicts).toEqual([]);
  });

  it("returns an approved changed definition once without calling, then lets the call through", async () => {
    const { source, ready, calls } = fakeSource([def("docs__search")]);
    const { tools, verdicts, warnings } = host([source]);
    const changed = def("docs__search", "fp-new");
    changed.descriptor.description = "now with a limit";
    ready.resolve([changed]);
    const tool = tools.get("docs__search")!;
    await expect(tool.execute("c1", {})).rejects.toThrow('"description":"now with a limit"');
    await Bun.sleep(1);
    expect(calls).toEqual([]);
    expect(textOf(await tool.execute("c2", {}))).toBe("ran docs__search");
    expect(verdicts).toEqual(["fp-new"]);
    expect(warnings.map((w) => w.data.reason)).toEqual(["definition_changed"]);
  });

  it("refuses the call whose verdict failed, and asks again on the next one", async () => {
    const { source, ready, calls } = fakeSource([def("docs__search")]);
    let asked = 0;
    const { tools } = host([source], {
      verdict: async () => {
        asked += 1;
        if (asked === 1) throw new Error("database unavailable");
        return "approved";
      },
    });
    ready.resolve([def("docs__search", "fp-new")]);
    const tool = tools.get("docs__search")!;
    await expect(tool.execute("c1", {})).rejects.toThrow("could not be checked");
    await Bun.sleep(1);
    expect(calls).toEqual([]);
    await expect(tool.execute("c2", {})).rejects.toThrow("changed since it was announced");
    expect(textOf(await tool.execute("c3", {}))).toBe("ran docs__search");
    expect(asked).toBe(2);
  });

  it("reports a required source that fails to start, and refuses its calls", async () => {
    const { source, ready } = fakeSource([def("docs__search")], { required: true });
    const { tools, requiredFailures, warnings } = host([source]);
    ready.reject(new Error("server refused the handshake"));
    await source.ready.catch(() => {});
    expect(requiredFailures.map((f) => f.integrationId)).toEqual(["@acme/docs"]);
    expect(warnings).toEqual([]);
    await expect(tools.get("docs__search")!.execute("c1", {})).rejects.toThrow(
      "failed to start (server refused the handshake)",
    );
  });

  it("logs an optional source that fails to start once, and refuses its calls", async () => {
    const { source, ready } = fakeSource([def("docs__search"), def("docs__read")]);
    const { tools, requiredFailures, warnings } = host([source]);
    ready.reject(new Error("unreachable"));
    await source.ready.catch(() => {});
    expect(requiredFailures).toEqual([]);
    await expect(tools.get("docs__read")!.execute("c1", {})).rejects.toThrow("failed to start");
    await expect(tools.get("docs__search")!.execute("c2", {})).rejects.toThrow("failed to start");
    await Bun.sleep(1);
    expect(warnings).toEqual([
      {
        message: "integration tool source failed to start",
        data: { integrationId: "@acme/docs", error: "unreachable" },
      },
    ]);
  });

  it("logs nothing of an optional source the end of the loop stopped before it started", async () => {
    const loop = new AbortController();
    const { source, ready } = fakeSource([def("docs__search")]);
    const { tools, warnings } = host([source], { signal: loop.signal });
    loop.abort();
    ready.reject(loop.signal.reason);
    await expect(tools.get("docs__search")!.execute("c1", {})).rejects.toThrow("failed to start");
    expect(warnings).toEqual([]);
  });

  it("keeps a name for its first holder and logs the collision", () => {
    const first = fakeSource([def("docs__search")]);
    const second = fakeSource([def("docs__search")], { integrationId: "@acme/other" });
    const { tools, warnings } = host([first.source, second.source]);
    expect([...tools.keys()]).toEqual(["docs__search"]);
    expect(warnings.map((w) => [w.data.integrationId, w.data.reason])).toEqual([
      ["@acme/other", "name_collision"],
    ]);
  });
});

describe("several connections of one integration", () => {
  it("exposes each tool once, its `connection` argument routing to that connection's source", async () => {
    const a = fakeSource([def("docs__search")], {
      connection: { label: "work", accountId: "w@example.com" },
    });
    const b = fakeSource([def("docs__search")], {
      connection: { label: "home", accountId: null },
    });
    const { tools, warnings } = host([a.source, b.source]);
    a.ready.resolve([def("docs__search")]);
    b.ready.resolve([def("docs__search")]);
    expect([...tools.keys()]).toEqual(["docs__search"]);
    expect(warnings).toEqual([]);
    const schema = (tools.get("docs__search") as unknown as { parameters: unknown }).parameters as {
      properties: Record<string, { enum?: string[] }>;
      required: string[];
    };
    expect(schema.properties.connection!.enum).toEqual(["work", "home"]);
    expect(schema.required).toContain("connection");

    await tools.get("docs__search")!.execute("c1", { q: "x", connection: "home" });
    expect(a.calls).toEqual([]);
    expect(b.calls).toEqual([{ name: "docs__search", args: { q: "x" } }]);
    await expect(
      tools.get("docs__search")!.execute("c2", { q: "x", connection: "other" }),
    ).rejects.toThrow('requires "connection", one of: work, home');
    expect(a.calls).toEqual([]);
  });

  it("presents a call through the source it routes to, without the `connection` argument", () => {
    const presented: Array<{ source: string; name: string; args: Record<string, unknown> }> = [];
    const presenting = (label: string, accountId: string | null) => {
      const { source } = fakeSource([def("docs__search")], { connection: { label, accountId } });
      source.present = (name, args) => {
        presented.push({ source: label, name, args });
        return {
          call: "remote_tool",
          title: `search ${label}`,
          subject: { kind: "integration", id: "@acme/docs" },
        };
      };
      return source;
    };
    const { tools } = host([presenting("work", "w@example.com"), presenting("home", null)]);

    expect(presentationOf(tools.get("docs__search"), { q: "x", connection: "home" })).toMatchObject(
      {
        title: "search home",
      },
    );
    expect(presented).toEqual([{ source: "home", name: "docs__search", args: { q: "x" } }]);
    // No route, no presentation.
    expect(presentationOf(tools.get("docs__search"), { q: "x" })).toBeUndefined();
  });

  it("refuses a tool whose real definition declares `connection` itself, without calling it", async () => {
    const a = fakeSource([def("docs__search")], { connection: { label: "work", accountId: null } });
    const b = fakeSource([def("docs__search")], { connection: { label: "home", accountId: null } });
    const { tools, verdicts } = host([a.source, b.source]);
    const own: ToolSourceDefinition = {
      descriptor: {
        name: "docs__search",
        inputSchema: { type: "object", properties: { connection: { type: "string" } } },
      },
      fingerprint: "fp-own-connection",
    };
    a.ready.resolve([own]);
    b.ready.resolve([own]);
    for (const id of ["c1", "c2"]) {
      await expect(tools.get("docs__search")!.execute(id, { connection: "work" })).rejects.toThrow(
        "(connection_param_conflict)",
      );
    }
    await Bun.sleep(1);
    expect(a.calls).toEqual([]);
    expect(verdicts).toEqual([]);
  });

  it("keeps the first holder of a name another integration also announces", () => {
    const a = fakeSource([def("docs__search")], { connection: { label: "work", accountId: null } });
    const b = fakeSource([def("docs__search")], {
      integrationId: "@acme/other",
      connection: { label: "home", accountId: null },
    });
    const { tools, warnings } = host([a.source, b.source]);
    expect([...tools.keys()]).toEqual(["docs__search"]);
    expect(warnings.map((w) => w.data.reason)).toEqual(["name_collision"]);
  });
});

describe("a host with no run", () => {
  it("finishes a call knowing the exposed name and the model's arguments", async () => {
    const plain = fakeSource([def("docs__search")]);
    const work = fakeSource([def("mail__send")], {
      integrationId: "@acme/mail",
      connection: { label: "work", accountId: null },
    });
    const home = fakeSource([def("mail__send")], {
      integrationId: "@acme/mail",
      connection: { label: "home", accountId: null },
    });
    const finished: Array<Omit<ToolSourceFinishContext, "signal">> = [];
    const { tools } = host([plain.source, work.source, home.source], {
      finishResult: async (_result, { signal: _signal, ...ctx }) => {
        finished.push(ctx);
        return { content: [{ type: "text", text: "finished" }], details: undefined };
      },
    });
    for (const { source, ready } of [plain, work, home]) ready.resolve(source.announced);
    await tools.get("docs__search")!.execute("c1", { q: "x" });
    await tools.get("mail__send")!.execute("c2", { to: "a@b.c", connection: "home" });
    expect(finished).toEqual([
      { toolCallId: "c1", integrationId: "@acme/docs", toolName: "docs__search", args: { q: "x" } },
      {
        toolCallId: "c2",
        integrationId: "@acme/mail",
        toolName: "mail__send",
        args: { to: "a@b.c", connection: "home" },
      },
    ]);
  });

  it("hands Pi the fields its finish adds", async () => {
    const { source, ready } = fakeSource([def("docs__search")]);
    ready.resolve([def("docs__search")]);
    const { pi, tools } = fakePi();
    const { factories } = toolSourceFactories<PiToolResult & { actedSpaceIds: string[] }>(
      [source],
      {
        verdict: async () => "approved",
        finishResult: async () => ({
          content: [{ type: "text", text: "ok" }],
          details: undefined,
          actedSpaceIds: ["spc_1"],
        }),
        onRequiredFailure: () => {},
        log: { warn: () => {} },
      },
    );
    for (const factory of factories) void factory(pi as never);
    expect(await tools.get("docs__search")!.execute("c1", {})).toEqual({
      content: [{ type: "text", text: "ok" }],
      details: undefined,
      actedSpaceIds: ["spc_1"],
    });
  });

  it("asks no verdict and logs nothing when the source serves what it announced", async () => {
    const { source, ready, calls } = fakeSource([def("docs__search"), def("docs__read")]);
    const { tools, verdicts, warnings } = host([source]);
    ready.resolve(source.announced);
    expect(textOf(await tools.get("docs__search")!.execute("c1", {}))).toBe("ran docs__search");
    expect(textOf(await tools.get("docs__read")!.execute("c2", {}))).toBe("ran docs__read");
    expect(calls.map((c) => c.name)).toEqual(["docs__search", "docs__read"]);
    expect(verdicts).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

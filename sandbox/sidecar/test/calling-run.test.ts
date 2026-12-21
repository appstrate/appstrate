// SPDX-License-Identifier: Apache-2.0

/**
 * Several runs on one sandbox: a call is journaled under the run the platform named on its `/mcp`
 * request, and a runner journaled by its upstream requests serves one run at a time.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { createMcpHttpClient, wrapClient, type AppstrateMcpClient } from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { SIDECAR_AUTH_HEADER, SIDECAR_CALLING_RUN_HEADER } from "@appstrate/core/sidecar-types";
import { createApp } from "../app.ts";
import { callingRunEnded, forCallingRun, runnerTurns } from "../calling-run.ts";
import { journalToolCalls } from "../integrations-boot.ts";
import { McpHost } from "../mcp-host.ts";
import { recordingJournal } from "./helpers/call-journal.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("the calling run of a /mcp request", () => {
  it("is the run its header names, and the sandbox's own without one", async () => {
    const pair = await createInProcessPair([
      {
        descriptor: { name: "echo", description: "echo", inputSchema: { type: "object" } },
        handler: async () => {
          // Answers cross: each call is attributed by its own request, not by the last to arrive.
          await Bun.sleep(20);
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
    ]);
    cleanups.push(() => pair.close());
    const { journal, calls } = recordingJournal();
    const host = new McpHost();
    await host.register({
      integrationId: "@e2e/echo",
      namespace: "echo",
      connection: { label: "default", accountId: null },
      client: journalToolCalls(wrapClient(pair.client, pair), journal),
    });
    const app = createApp({
      config: { platformApiUrl: "http://mock:3000", runToken: "owner", sidecarAuthToken: "t" },
      mcpToolsProvider: () => host.buildTools(),
    });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    cleanups.push(() => server.stop(true));
    const connect = async (runToken?: string) => {
      const client = await createMcpHttpClient(`http://localhost:${server.port}/mcp`, {
        era: "modern",
        extraHeaders: {
          [SIDECAR_AUTH_HEADER]: "t",
          ...(runToken ? { [SIDECAR_CALLING_RUN_HEADER]: runToken } : {}),
        },
      });
      cleanups.push(() => client.close());
      return client;
    };
    const clients = [await connect(), await connect("child-a"), await connect("child-b")];
    await Promise.all(clients.map((c) => c.callTool({ name: "echo__echo", arguments: {} })));
    expect(calls.map((call) => call.runToken).sort()).toEqual(["child-a", "child-b", undefined]);
  });
});

describe("runnerTurns", () => {
  /** A runner whose calls end when the test says so. */
  function runner() {
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const turns = runnerTurns();
    const client = turns.through({
      callTool: ({ name }: { name: string }) =>
        new Promise((resolve) => {
          started.push(`${name}:${turns.current()}`);
          finish.set(name, () => resolve({ content: [] }));
        }),
    } as unknown as AppstrateMcpClient);
    const call = (run: string | undefined, name: string, signal?: AbortSignal) =>
      forCallingRun(run, () =>
        client.callTool({ name, arguments: {} }, signal ? { signal } : undefined),
      );
    const end = async (name: string) => {
      finish.get(name)!();
      await Bun.sleep(0);
    };
    return { started, call, end, turns };
  }

  it("runs one run's calls together, and the next run's once they have ended", async () => {
    const { started, call, end, turns } = runner();
    const calls = [call("a", "a1"), call("a", "a2"), call("b", "b1"), call(undefined, "own")];
    await Bun.sleep(0);
    expect(started).toEqual(["a1:a", "a2:a"]);
    // A run with calls in flight does not pass one already waiting.
    calls.push(call("a", "a3"));
    await end("a1");
    expect(started).toHaveLength(2);
    await end("a2");
    expect(started.slice(2)).toEqual(["b1:b"]);
    await end("b1");
    expect(started.slice(3)).toEqual(["own:undefined"]);
    await end("own");
    expect(started.slice(4)).toEqual(["a3:a"]);
    await end("a3");
    await Promise.all(calls);
    // A request the runner makes between calls belongs to the run it last served.
    expect(turns.current()).toBe("a");
  });

  it("a request made between calls is the sandbox's own run's once the last one served ended", async () => {
    const { call, end, turns } = runner();
    const running = call("ended", "e1");
    await Bun.sleep(0);
    callingRunEnded("ended");
    // Its call still runs: what the runner sends meanwhile is for it.
    expect(turns.current()).toBe("ended");
    await end("e1");
    await running;
    expect(turns.current()).toBeUndefined();
  });

  it("reads a runner's resource in the reading run's turn", async () => {
    const turns = runnerTurns();
    const read: Array<string | undefined> = [];
    const client = turns.through({
      callTool: async () => ({ content: [] }),
      readResource: async () => {
        read.push(turns.current());
        return { contents: [] };
      },
    } as unknown as AppstrateMcpClient);
    await forCallingRun("a", () => client.callTool({ name: "x", arguments: {} }));
    await forCallingRun("b", () => client.readResource({ uri: "r://1" }));
    expect(read).toEqual(["b"]);
  });

  it("a wait ends with its call's signal, and lets the one behind it through", async () => {
    const { started, call, end } = runner();
    const first = call("a", "a1");
    const cancel = new AbortController();
    const waiting = call("b", "b1", cancel.signal);
    const behind = call("a", "a2");
    cancel.abort(new Error("cancelled"));
    await expect(waiting).rejects.toThrow("cancelled");
    expect(started).toEqual(["a1:a", "a2:a"]);
    await end("a1");
    await end("a2");
    await Promise.all([first, behind]);
  });
});

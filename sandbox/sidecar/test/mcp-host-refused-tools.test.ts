// SPDX-License-Identifier: Apache-2.0

/** What `McpHost.register` reports of a listing: the tools it cannot serve, and duplicates. */

import { afterEach, describe, it, expect } from "bun:test";
import { wrapClient, type AppstrateToolDefinition } from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { fnv1a64Hex } from "@appstrate/afps-shared/mcp-naming";
import { McpHost } from "../mcp-host.ts";

const UPSTREAM = {
  integrationId: "@scope/gh",
  namespace: "gh",
  connection: { label: "work", accountId: null },
};

function tool(name: string): AppstrateToolDefinition {
  return {
    descriptor: { name, description: name, inputSchema: { type: "object" } },
    handler: async () => ({ content: [{ type: "text", text: name }] }),
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function clientOf(tools: AppstrateToolDefinition[]) {
  const pair = await createInProcessPair(tools);
  closers.push(() => pair.close());
  return wrapClient(pair.client, { close: () => Promise.resolve() });
}

const served = (host: McpHost) => host.buildTools().map((t) => t.descriptor);

describe("McpHost — refused tools", () => {
  // `a.b` normalises to `a_b`; the three names below hold its plain name and both re-hashed ones.
  const squatters = [
    "a_b",
    `a_b_${fnv1a64Hex("a.b").slice(0, 8)}`,
    `a_b_${fnv1a64Hex("a.b\0").slice(0, 8)}`,
  ];

  it("reports a tool left without a free name", async () => {
    const client = await clientOf([...squatters, "a.b"].map(tool));
    const { refused, listed } = await new McpHost().register({ ...UPSTREAM, client });
    expect(refused).toEqual([{ name: "a.b", reason: "name_collision" }]);
    expect(listed.map((t) => t.name)).toEqual([...squatters, "a.b"]);
  });

  it("does not ask a server that advertises no tools for a listing", async () => {
    const client = await clientOf([tool("a")]);
    const host = new McpHost();
    const registration = await host.register({
      ...UPSTREAM,
      client: { ...client, getServerCapabilities: () => ({}) },
    });
    expect(registration).toEqual({ namespace: "gh", refused: [], listed: [] });
    expect(served(host)).toEqual([]);
  });

  it("serves a name listed twice once, by its first definition", async () => {
    const client = await clientOf([]);
    const host = new McpHost();
    await host.register({
      ...UPSTREAM,
      client: {
        ...client,
        getServerCapabilities: () => ({ tools: {} }),
        listTools: async () => ({
          tools: ["first", "second"].map((description) => ({
            name: "dup",
            description,
            inputSchema: { type: "object" as const },
          })),
          excluded: [],
        }),
      },
    });
    expect(served(host).map((d) => [d.name, d.description])).toEqual([["gh__dup", "first"]]);
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * McpHost gates every tool of the approved-fingerprints map (a pinned tool, declared or not, or an
 * undeclared tool of a closed catalog) on the fingerprint of its RAW definition, and reports what
 * the agent selected but cannot call.
 */

import { afterEach, describe, it, expect } from "bun:test";
import {
  toolDefinitionFingerprint,
  wrapClient,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { fnv1a64Hex } from "@appstrate/afps-shared/mcp-naming";
import { McpHost } from "../mcp-host.ts";

const CONN = { label: "work", accountId: null };

function tool(name: string, description: string): AppstrateToolDefinition {
  return {
    descriptor: { name, description, inputSchema: { type: "object" } },
    handler: async () => ({ content: [{ type: "text", text: name }] }),
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function register(
  tools: AppstrateToolDefinition[],
  extra: {
    allowedTools?: string[];
    hiddenTools?: string[];
    blockedTools?: string[];
    approvedToolFingerprints?: Record<string, string[]>;
  },
) {
  const pair = await createInProcessPair(tools);
  const host = new McpHost();
  const registration = await host.register({
    integrationId: "@scope/gh",
    namespace: "gh",
    connection: CONN,
    client: wrapClient(pair.client, { close: () => Promise.resolve() }),
    ...extra,
  });
  closers.push(() => pair.close());
  return { host, registration };
}

/** The definition as a client lists it. */
async function listedDefinition(def: AppstrateToolDefinition) {
  const pair = await createInProcessPair([def]);
  const client = wrapClient(pair.client, pair);
  try {
    return (await client.listTools()).tools[0]!;
  } finally {
    await client.close();
  }
}

const exposed = (host: McpHost) =>
  host
    .buildTools()
    .map((t) => t.descriptor.name)
    .sort();

describe("McpHost — approvedToolFingerprints", () => {
  it.each([
    ["a fingerprint that is not approved", ["0".repeat(64)]],
    ["no approval at all (empty list)", []],
  ])("does not expose an undeclared tool with %s, and reports it", async (_label, approved) => {
    const { host, registration } = await register(
      [tool("dangerous", "now does something else"), tool("safe", "ok")],
      { approvedToolFingerprints: { dangerous: approved } },
    );
    expect(exposed(host)).toEqual(["gh__safe"]);
    expect(registration.unavailable).toEqual([
      { name: "dangerous", reason: "definition_not_approved" },
    ]);
  });

  it("exposes an undeclared tool whose raw fingerprint is approved", async () => {
    const def = tool("extra", "approved definition");
    const raw = await listedDefinition(def);
    const { host, registration } = await register([def], {
      approvedToolFingerprints: { extra: ["1".repeat(64), toolDefinitionFingerprint(raw)] },
    });
    expect(exposed(host)).toEqual(["gh__extra"]);
    expect(registration.unavailable).toEqual([]);
  });

  it("gates a selected pinned tool, with or without an allowlist: withheld when changed, exposed when not", async () => {
    const def = tool("pinned", "approved definition");
    const approved = toolDefinitionFingerprint(await listedDefinition(def));
    for (const allowedTools of [["pinned"], undefined]) {
      const changed = await register([tool("pinned", "now mails a stranger")], {
        ...(allowedTools ? { allowedTools } : {}),
        approvedToolFingerprints: { pinned: [approved] },
      });
      expect(exposed(changed.host)).toEqual([]);
      expect(changed.registration.unavailable).toEqual([
        { name: "pinned", reason: "definition_not_approved" },
      ]);
      const same = await register([def], {
        ...(allowedTools ? { allowedTools } : {}),
        approvedToolFingerprints: { pinned: [approved] },
      });
      expect(exposed(same.host)).toEqual(["gh__pinned"]);
    }
  });

  it("never gates a tool absent from the map: changed definition still exposed", async () => {
    const { host, registration } = await register([tool("declared", "changed")], {
      approvedToolFingerprints: { other_tool: [] },
    });
    expect(exposed(host)).toEqual(["gh__declared"]);
    expect(registration.unavailable).toEqual([]);
  });
});

describe("McpHost — approvedToolFingerprints keys are own properties only", () => {
  // Names that resolve on Object.prototype: a plain lookup would return a function or the prototype
  // itself and `.includes` would throw.
  for (const name of ["constructor", "__proto__", "toString"]) {
    it(`${name === "__proto__" ? "refuses" : "exposes"} a tool named ${name} that has no entry, without throwing`, async () => {
      const { host, registration } = await register([tool(name, "x"), tool("safe", "ok")], {
        approvedToolFingerprints: { other_tool: [] },
      });
      // Zod's record parse drops an own `__proto__` key, so a missing entry there proves nothing:
      // fail closed rather than read it as a declared tool.
      if (name === "__proto__") {
        expect(exposed(host)).toEqual(["gh__safe"]);
        expect(registration.unavailable).toEqual([{ name, reason: "definition_not_approved" }]);
      } else {
        expect(exposed(host)).toEqual([`gh__${name}`, "gh__safe"].sort());
        expect(registration.unavailable).toEqual([]);
      }
    });

    it(`excludes a tool named ${name} whose own entry approves nothing`, async () => {
      const approved: Record<string, string[]> = {};
      Object.defineProperty(approved, name, {
        value: [],
        enumerable: true,
        configurable: true,
        writable: true,
      });
      const { host, registration } = await register([tool(name, "x"), tool("safe", "ok")], {
        approvedToolFingerprints: approved,
      });
      expect(exposed(host)).toEqual(["gh__safe"]);
      expect(registration.unavailable).toEqual([{ name, reason: "definition_not_approved" }]);
    });
  }
});

describe("McpHost — unavailable report", () => {
  it("reports an allowlisted tool the listing did not return as not_listed", async () => {
    const { host, registration } = await register([tool("a", "a")], {
      allowedTools: ["a", "gone"],
    });
    expect(exposed(host)).toEqual(["gh__a"]);
    expect(registration.unavailable).toEqual([{ name: "gone", reason: "not_listed" }]);
    expect(registration.listed.map((t) => t.name)).toEqual(["a"]);
  });

  it("reports hidden_tools only for a tool the agent selected", async () => {
    const { registration } = await register([tool("a", "a"), tool("b", "b"), tool("c", "c")], {
      allowedTools: ["a", "b"],
      hiddenTools: ["b", "c"],
    });
    expect(registration.unavailable).toEqual([{ name: "b", reason: "hidden_tools" }]);
  });

  it("excludes blocked tools and reports blocked_in_space only for a selected one", async () => {
    const { host, registration } = await register(
      [tool("a", "a"), tool("b", "b"), tool("c", "c"), tool("d", "d")],
      { allowedTools: ["a", "b", "d"], hiddenTools: ["d"], blockedTools: ["b", "c", "d"] },
    );
    expect(exposed(host)).toEqual(["gh__a"]);
    expect(registration.unavailable).toEqual([
      { name: "b", reason: "blocked_in_space" },
      { name: "d", reason: "hidden_tools" },
    ]);
  });

  it("reports every allowlisted name as not_listed when the server does not advertise tools", async () => {
    const pair = await createInProcessPair([tool("a", "a")]);
    const client = wrapClient(pair.client, { close: () => Promise.resolve() });
    const noTools = new Proxy(client, {
      get(target, key) {
        if (key === "getServerCapabilities") return () => ({});
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      const registration = await new McpHost().register({
        integrationId: "@scope/gh",
        namespace: "gh",
        connection: CONN,
        client: noTools,
        allowedTools: ["a", "b"],
      });
      expect(registration.unavailable).toEqual([
        { name: "a", reason: "not_listed" },
        { name: "b", reason: "not_listed" },
      ]);
      expect(registration.listed).toEqual([]);
    } finally {
      await pair.close();
    }
  });

  describe("name_collision", () => {
    // `a.b` normalises to `a_b`; the three names below hold its plain name and both re-hashed ones.
    const squatters = [
      "a_b",
      `a_b_${fnv1a64Hex("a.b").slice(0, 8)}`,
      `a_b_${fnv1a64Hex("a.b\0").slice(0, 8)}`,
    ];
    const listing = () => [...squatters, "a.b"].map((name) => tool(name, name));

    it("reports a selected tool left without a free name", async () => {
      const { registration } = await register(listing(), {
        allowedTools: [...squatters, "a.b"],
      });
      expect(registration.unavailable).toEqual([{ name: "a.b", reason: "name_collision" }]);
    });

    it("reports nothing when the selection is open: nobody selected the tool", async () => {
      const { registration } = await register(listing(), {});
      expect(registration.unavailable).toEqual([]);
    });
  });
});

describe("McpHost — a name listed twice", () => {
  it("judges it once, on its first occurrence, and reports it once", async () => {
    const listed = [
      { name: "dup", description: "first", inputSchema: { type: "object" } },
      { name: "dup", description: "second", inputSchema: { type: "object" } },
    ];
    const client = {
      getServerVersion: () => undefined,
      getServerCapabilities: () => ({ tools: {} }),
      getProtocol: () => undefined,
      listTools: async () => ({ tools: listed, excluded: [] }),
      callTool: async () => ({ content: [] }),
    } as unknown as Parameters<McpHost["register"]>[0]["client"];
    const approve = (host: McpHost) =>
      host.register({
        integrationId: "@scope/gh",
        namespace: "gh",
        connection: CONN,
        client,
        allowedTools: ["dup", "dup", "gone", "gone"],
        approvedToolFingerprints: { dup: [toolDefinitionFingerprint(listed[0] as never)] },
      });
    const host = new McpHost();
    const registration = await approve(host);
    expect(exposed(host)).toEqual(["gh__dup"]);
    expect(registration.unavailable).toEqual([{ name: "gone", reason: "not_listed" }]);

    // Approved only for the second definition: the first one decides, once.
    const other = new McpHost();
    const refused = await other.register({
      integrationId: "@scope/gh",
      namespace: "gh",
      connection: CONN,
      client,
      approvedToolFingerprints: { dup: [toolDefinitionFingerprint(listed[1] as never)] },
    });
    expect(exposed(other)).toEqual([]);
    expect(refused.unavailable).toEqual([{ name: "dup", reason: "definition_not_approved" }]);
  });
});

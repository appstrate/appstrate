// SPDX-License-Identifier: Apache-2.0

/**
 * The run-level and authoring rules are core's (`agentCapabilities`) and are
 * pinned exhaustively in `packages/core/test/permissions.test.ts`. What is this
 * module's own is `invokes` — the transport conjunction core does not know —
 * and that it gates every level, so that is what is pinned here.
 */

import { describe, expect, it } from "bun:test";
import {
  canAuthorPackages,
  canComposeInlineRuns,
  canPinSkills,
  turnCapabilities,
} from "../src/chat/capabilities.ts";

describe("turnCapabilities", () => {
  it("puts `invokes` in every level: no MCP pair, no run level and no authoring", () => {
    // The whole point of the type: a grant the turn cannot dispatch is a grant
    // it cannot use. Each case below holds every run/authoring permission and
    // drops one half of the pair.
    const acting = ["agents:run", "agents:write", "runs:read-all"];
    const levels = (held: Set<string>) => {
      const { invokes, runLevel, authors } = turnCapabilities((p) => held.has(p), []);
      return { invokes, runLevel, authors };
    };
    for (const transport of [[], ["mcp:read"], ["mcp:invoke"]]) {
      expect(levels(new Set([...transport, ...acting]))).toEqual({
        invokes: false,
        runLevel: "none",
        authors: false,
      });
    }
    // Control: with both halves the same grants reach the top level.
    expect(levels(new Set(["mcp:read", "mcp:invoke", ...acting]))).toEqual({
      invokes: true,
      runLevel: "compose",
      authors: true,
    });
  });

  it("names the transport `mcp:read` alone: without it the turn holds no tool", () => {
    const transport = (held: string[]) => turnCapabilities((p) => held.includes(p), []).transport;
    expect(transport(["mcp:read"])).toBe(true);
    expect(transport(["mcp:invoke", "skills:read", "agents:run"])).toBe(false);
  });

  it("reads skills on the transport alone: `resources/read` needs no dispatch", () => {
    const readsSkills = (held: string[]) =>
      turnCapabilities((p) => held.includes(p), []).readsSkills;
    expect(readsSkills(["mcp:read", "skills:read"])).toBe(true);
    expect(readsSkills(["skills:read", "mcp:invoke"])).toBe(false);
    expect(readsSkills(["mcp:read", "mcp:invoke"])).toBe(false);
  });
});

describe("canAuthorPackages", () => {
  const authoring = ["mcp:read", "mcp:invoke", "agents:write"];

  it("needs the turn itself (`chat:write`) on top of authoring", () => {
    const held = (extra: string[]) => {
      const set = new Set([...authoring, ...extra]);
      return (p: string) => set.has(p);
    };
    expect(canAuthorPackages(held(["chat:write"]))).toBe(true);
    expect(canAuthorPackages(held([]))).toBe(false);
  });

  it("holds on a write on ANY package type, not only on agents", () => {
    for (const write of ["skills:write", "integrations:write"]) {
      const set = new Set(["chat:write", "mcp:read", "mcp:invoke", write]);
      expect(canAuthorPackages((p) => set.has(p))).toBe(true);
    }
    const none = new Set(["chat:write", "mcp:read", "mcp:invoke", "skills:read"]);
    expect(canAuthorPackages((p) => none.has(p))).toBe(false);
  });
});

describe("canComposeInlineRuns", () => {
  const composing = ["mcp:read", "mcp:invoke", "agents:write", "agents:run", "runs:read"];
  const held = (set: string[]) => (p: string) => set.includes(p);

  it("needs the turn (`chat:write`) and the compose run level", () => {
    expect(canComposeInlineRuns(held(["chat:write", ...composing]))).toBe(true);
    expect(canComposeInlineRuns(held(composing))).toBe(false);
  });

  it("is refused to a caller who may only launch saved agents", () => {
    const launcher = composing.filter((p) => p !== "agents:write");
    expect(canComposeInlineRuns(held(["chat:write", ...launcher]))).toBe(false);
  });
});

describe("canPinSkills", () => {
  it("needs the caller to write the conversation and read skills, not to dispatch", () => {
    const pinner = ["chat:write", "skills:read"];
    const held = (set: string[]) => (p: string) => set.includes(p);
    // The pinned skills are read by the chat with the caller's own authority,
    // so a caller without the MCP pair still injects them.
    expect(canPinSkills(held(pinner))).toBe(true);
    for (const missing of pinner) {
      expect(canPinSkills(held(pinner.filter((p) => p !== missing)))).toBe(false);
    }
  });
});

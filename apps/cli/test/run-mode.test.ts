// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `resolveExecutionMode` and `validateOptsForMode` —
 * the two pure functions that govern the dual-default behaviour of
 * `appstrate run` (id → remote, path → local).
 *
 * Pure logic, no I/O: these tests are intentionally cheap so the full
 * matrix (target × flag combinations × validation) stays exhaustive.
 */

import { describe, it, expect } from "bun:test";
import {
  resolveExecutionMode,
  validateOptsForMode,
  ExecutionModeError,
} from "../src/commands/run/mode.ts";
import { parseRunTarget } from "../src/commands/run/package-spec.ts";

const idTarget = parseRunTarget("@system/hello-world");
const pathTarget = parseRunTarget("./bundle.afps");

describe("resolveExecutionMode — defaults", () => {
  it("defaults id-mode targets to remote", () => {
    expect(resolveExecutionMode(idTarget, {})).toBe("remote");
  });

  it("defaults path-mode targets to local", () => {
    expect(resolveExecutionMode(pathTarget, {})).toBe("local");
  });

  it("defaults id-mode targets with a pinned spec to remote", () => {
    const target = parseRunTarget("@system/hello-world@1.0.0");
    expect(resolveExecutionMode(target, {})).toBe("remote");
  });
});

describe("resolveExecutionMode — explicit --local", () => {
  it("forces local for an id target", () => {
    expect(resolveExecutionMode(idTarget, { local: true })).toBe("local");
  });

  it("is a no-op for a path target (already local)", () => {
    expect(resolveExecutionMode(pathTarget, { local: true })).toBe("local");
  });
});

describe("resolveExecutionMode — explicit --remote", () => {
  it("keeps remote for an id target (no-op)", () => {
    expect(resolveExecutionMode(idTarget, { remote: true })).toBe("remote");
  });

  it("rejects a path target", () => {
    expect(() => resolveExecutionMode(pathTarget, { remote: true })).toThrow(ExecutionModeError);
  });

  it("rejection message mentions the path/remote conflict", () => {
    try {
      resolveExecutionMode(pathTarget, { remote: true });
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof ExecutionModeError)) throw err;
      expect(err.message).toMatch(/--remote does not support local bundle paths/);
      expect(err.hint).toMatch(/`@scope\/agent` id/);
    }
  });
});

describe("resolveExecutionMode — flag conflict", () => {
  it("rejects --local + --remote together", () => {
    expect(() => resolveExecutionMode(idTarget, { local: true, remote: true })).toThrow(
      ExecutionModeError,
    );
  });

  it("conflict error names both flags", () => {
    try {
      resolveExecutionMode(idTarget, { local: true, remote: true });
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof ExecutionModeError)) throw err;
      expect(err.message).toMatch(/--local and --remote are mutually exclusive/);
    }
  });

  it("rejects flag conflict even on a path target", () => {
    // The conflict is decided BEFORE the path/remote rule, so the
    // user gets the more specific error first.
    expect(() => resolveExecutionMode(pathTarget, { local: true, remote: true })).toThrow(
      /mutually exclusive/,
    );
  });
});

describe("validateOptsForMode — local mode", () => {
  it("accepts every local-execution flag", () => {
    expect(() =>
      validateOptsForMode("local", {
        snapshot: "/tmp/s.json",
        credsFile: "/tmp/c.json",
        llmApiKey: "sk-test",
        modelApi: "openai-responses",
        modelSource: "env",
        integrations: "local",
        report: "true",
        reportFallback: "console",
        sinkTtl: 600,
      }),
    ).not.toThrow();
  });

  it.each([
    ["--cancel-on-exit", { cancelOnExit: true }],
    ["--no-cancel-on-exit", { cancelOnExit: false }],
  ])("rejects %s in local mode (no platform-side run to keep alive)", (flag, opts) => {
    try {
      validateOptsForMode("local", opts);
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof ExecutionModeError)) throw err;
      expect(err.message).toContain(flag);
      expect(err.hint).toMatch(/--remote/);
    }
  });

  it("rejects --attach in local mode, listed with every other refused flag", () => {
    try {
      validateOptsForMode("local", { cancelOnExit: true, attach: ["./report.pdf"] });
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof ExecutionModeError)) throw err;
      expect(err.message).toContain("  --cancel-on-exit — ");
      expect(err.message).toContain(
        "  --attach — a file the platform stores cannot reach a run executed on this machine",
      );
      expect(err.hint).toMatch(/--remote/);
    }
  });

  it("stays silent when neither remote-only flag was passed", () => {
    expect(() =>
      validateOptsForMode("local", { cancelOnExit: undefined, attach: [] }),
    ).not.toThrow();
  });
});

describe("validateOptsForMode — remote mode", () => {
  it("accepts an empty opts object", () => {
    expect(() => validateOptsForMode("remote", {})).not.toThrow();
  });

  it("accepts --cancel-on-exit in both directions (remote-only flag)", () => {
    expect(() => validateOptsForMode("remote", { cancelOnExit: true })).not.toThrow();
    expect(() => validateOptsForMode("remote", { cancelOnExit: false })).not.toThrow();
  });

  it("accepts --attach (remote-only flag)", () => {
    expect(() => validateOptsForMode("remote", { attach: ["./report.pdf"] })).not.toThrow();
  });

  it("accepts --integrations=remote (the implicit default)", () => {
    expect(() => validateOptsForMode("remote", { integrations: "remote" })).not.toThrow();
  });

  it.each([
    ["snapshot", { snapshot: "/tmp/s.json" }],
    ["credsFile", { credsFile: "/tmp/c.json" }],
    ["llmApiKey", { llmApiKey: "sk-test" }],
    ["modelApi", { modelApi: "openai-responses" }],
    ["modelSource", { modelSource: "env" }],
    ["report", { report: "true" }],
    ["reportFallback", { reportFallback: "console" }],
    ["sinkTtl", { sinkTtl: 600 }],
  ])("rejects %s in remote mode", (_label, opts) => {
    expect(() => validateOptsForMode("remote", opts)).toThrow(ExecutionModeError);
  });

  it("rejects --integrations=local|none in remote mode", () => {
    expect(() => validateOptsForMode("remote", { integrations: "local" })).toThrow(
      ExecutionModeError,
    );
    expect(() => validateOptsForMode("remote", { integrations: "none" })).toThrow(
      ExecutionModeError,
    );
  });

  it("error message lists every offender so the user fixes them in one pass", () => {
    try {
      validateOptsForMode("remote", {
        snapshot: "/tmp/s.json",
        credsFile: "/tmp/c.json",
        llmApiKey: "sk-test",
      });
      throw new Error("expected throw");
    } catch (err) {
      if (!(err instanceof ExecutionModeError)) throw err;
      expect(err.message).toMatch(/--snapshot/);
      expect(err.message).toMatch(/--creds-file/);
      expect(err.message).toMatch(/--llm-api-key/);
      expect(err.hint).toMatch(/--local/);
    }
  });
});

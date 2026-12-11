// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect } from "bun:test";
import { pickOperatorSidecarEnv, SIDECAR_OPERATOR_ENV_KEYS } from "../src/sidecar-operator-env.ts";

describe("pickOperatorSidecarEnv", () => {
  // Snapshot/restore helper so each test sees a known starting env.
  //
  // It CLEARS every listed key before applying the caller's overrides, rather
  // than only the keys the caller names. The tests below assert an exact shape,
  // so any listed key that happens to be set in the ambient environment would
  // otherwise leak into the result — which is exactly what happened when
  // `LOG_LEVEL` joined `SIDECAR_OPERATOR_ENV_KEYS` (it is set by nearly every
  // shell and by `.env`). Clearing the whole list keeps the isolation correct
  // for whatever key is added next, instead of loosening the assertions.
  function withEnv(values: Record<string, string | undefined>, fn: () => void): void {
    const originals: Record<string, string | undefined> = {};
    for (const key of SIDECAR_OPERATOR_ENV_KEYS) {
      originals[key] = process.env[key];
      delete process.env[key];
    }
    try {
      for (const [k, v] of Object.entries(values)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fn();
    } finally {
      for (const [k, v] of Object.entries(originals)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it("returns an empty record when no keys are set", () => {
    withEnv(
      { SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: undefined, SIDECAR_MAX_MCP_ENVELOPE_BYTES: undefined },
      () => {
        expect(pickOperatorSidecarEnv()).toEqual({});
      },
    );
  });

  it("forwards all set keys by default", () => {
    withEnv(
      { SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: "8000", SIDECAR_MAX_MCP_ENVELOPE_BYTES: "33554432" },
      () => {
        expect(pickOperatorSidecarEnv()).toEqual({
          SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: "8000",
          SIDECAR_MAX_MCP_ENVELOPE_BYTES: "33554432",
        });
      },
    );
  });

  it("omits empty-string values (would crash sidecar boot)", () => {
    withEnv(
      { SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: "", SIDECAR_MAX_MCP_ENVELOPE_BYTES: "33554432" },
      () => {
        const out = pickOperatorSidecarEnv();
        expect(out.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS).toBeUndefined();
        expect(out.SIDECAR_MAX_MCP_ENVELOPE_BYTES).toBe("33554432");
      },
    );
  });

  // The sidecar parses these with `readPositiveIntEnv`, which THROWS at module
  // scope on the boot path — so forwarding a stale `=0` or `=100_000` would kill
  // the sidecar and fail every run.
  it("omits malformed numeric values instead of crashing the sidecar at boot", () => {
    for (const bad of ["0", "-1", "100_000", "200k", "8000.5", "NaN", "1e3x"]) {
      withEnv({ SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS: bad }, () => {
        expect(pickOperatorSidecarEnv().SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS).toBeUndefined();
      });
    }
  });

  it("still forwards well-formed numeric values", () => {
    withEnv(
      {
        SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS: "100000",
        SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: "8000",
      },
      () => {
        expect(pickOperatorSidecarEnv()).toEqual({
          SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS: "100000",
          SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: "8000",
        });
      },
    );
  });

  // The gate must be no stricter than the sidecar's own parse, or it would
  // silently drop values the sidecar would have honoured. `Number` trims, so
  // padded input is valid on BOTH sides — asserted here because the two live
  // in different processes and nothing else pins them together.
  it("forwards padded numerics, matching the sidecar's own Number() parse", () => {
    withEnv({ SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: " 4000 " }, () => {
      expect(pickOperatorSidecarEnv().SIDECAR_INLINE_TOOL_OUTPUT_TOKENS).toBe(" 4000 ");
    });
  });

  // Non-numeric keys are untouched: the sidecar either uses them verbatim or
  // already degrades safely, so filtering them would only lose information.
  it("leaves non-numeric keys alone, however odd their value", () => {
    withEnv({ LOG_LEVEL: "not-a-level", RUNNER_IMAGE_NODE: "ghcr.io/x/node:1.2.3" }, () => {
      const out = pickOperatorSidecarEnv();
      expect(out.LOG_LEVEL).toBe("not-a-level");
      expect(out.RUNNER_IMAGE_NODE).toBe("ghcr.io/x/node:1.2.3");
    });
  });

  // Each key is one the sidecar reads.
  it("forwards exactly the keys the sidecar reads", () => {
    expect([...SIDECAR_OPERATOR_ENV_KEYS].sort()).toEqual([
      "APPSTRATE_MCP_TOOL_TIMEOUT_MS",
      "LOG_LEVEL",
      "RUNNER_IMAGE_BINARY",
      "RUNNER_IMAGE_BUN",
      "RUNNER_IMAGE_NODE",
      "RUNNER_IMAGE_PYTHON",
      "RUNNER_IMAGE_UV",
      "SIDECAR_INLINE_TOOL_OUTPUT_TOKENS",
      "SIDECAR_MAX_MCP_ENVELOPE_BYTES",
      "SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS",
    ]);
  });

  it("respects the keys argument to filter what is returned", () => {
    withEnv(
      { SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: "8000", SIDECAR_MAX_MCP_ENVELOPE_BYTES: "33554432" },
      () => {
        const out = pickOperatorSidecarEnv(["SIDECAR_INLINE_TOOL_OUTPUT_TOKENS"]);
        expect(out).toEqual({ SIDECAR_INLINE_TOOL_OUTPUT_TOKENS: "8000" });
      },
    );
  });
});

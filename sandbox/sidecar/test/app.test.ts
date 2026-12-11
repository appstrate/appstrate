// SPDX-License-Identifier: Apache-2.0

/**
 * Coverage for the sidecar's `GET /health` and its idle-timeout bound.
 *
 * `/mcp` (mounted by `mountMcp`) is exercised in `mcp.test.ts`.
 * Credential-proxy invariants (cred fetch, allowlist matching, 401
 * retry) live in `credential-proxy.test.ts`.
 */

import { describe, it, expect } from "bun:test";
import { SIDECAR_IDLE_TIMEOUT_SECONDS, type AppDeps } from "../app.ts";
import { createTestApp } from "./helpers/authed-app.ts";

function makeDeps(overrides?: Partial<AppDeps>): AppDeps {
  return {
    config: { platformApiUrl: "http://mock:3000", runToken: "tok" },
    ...overrides,
  };
}

// --- SIDECAR_IDLE_TIMEOUT_SECONDS ---
//
// The actual `idleTimeout` value embedded in `server.ts`'s Bun.serve
// export. Pinned here (rather than in a `server.ts` import test) because
// `server.ts` has port-binding side effects at import time — bringing it
// into the test process would bind a real port. The constant lives in
// `app.ts` precisely so the bound can be asserted without that boot.

describe("SIDECAR_IDLE_TIMEOUT_SECONDS", () => {
  it("is set, sane, and under the run-tracker ceiling", () => {
    // Above the longest `GET /integrations` long-poll (`SIDECAR_LONG_POLL_MAX_MS`, 30 s) by a
    // wide margin, so a waiting request is never cut by the server.
    expect(SIDECAR_IDLE_TIMEOUT_SECONDS).toBeGreaterThan(60);
    // Must stay strictly under the run-tracker's 300 s timeout so
    // genuinely dead connections get reclaimed before the run is
    // forcibly killed. Bun also caps `idleTimeout` at 255 s.
    expect(SIDECAR_IDLE_TIMEOUT_SECONDS).toBeLessThan(300);
    expect(SIDECAR_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255);
  });
});

// --- GET /health ---

describe("GET /health", () => {
  it("returns 200", async () => {
    const app = createTestApp(makeDeps());
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("response has correct content-type", async () => {
    const app = createTestApp(makeDeps());
    const res = await app.request("/health");
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});

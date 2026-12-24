// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the generic resource-server auth-challenge registry +
 * responder. Pure logic over a throwaway Hono app — no DB, no auth pipeline.
 */

import { describe, it, expect, beforeEach, beforeAll, afterAll } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../src/types/index.ts";
import { proxyStatusMarker, relayedProxyStatus } from "../../src/lib/proxy-status.ts";
import {
  registerAuthChallenge,
  resolveAuthChallenge,
  resetAuthChallenges,
  snapshotAuthChallenges,
  restoreAuthChallenges,
  authChallengeResponder,
} from "../../src/lib/auth-challenges.ts";

// The registry is a process-wide singleton shared with the live app. Snapshot it
// before this file mutates it and restore afterwards so we don't wipe the app's
// registrations for later files in the same `bun test` process (order-safe).
let challengeSnapshot: ReturnType<typeof snapshotAuthChallenges>;
beforeAll(() => {
  challengeSnapshot = snapshotAuthChallenges();
});
afterAll(() => {
  restoreAuthChallenges(challengeSnapshot);
});

function appWith(status: number, preset?: string) {
  const app = new Hono<AppEnv>();
  app.use("*", authChallengeResponder());
  app.all("*", (c) => {
    if (preset) c.header("WWW-Authenticate", preset);
    return c.body("x", status as 200);
  });
  return app;
}

describe("auth-challenge registry", () => {
  beforeEach(() => resetAuthChallenges());

  it("resolves a builder for an exact path and a sub-path, but not a sibling", () => {
    registerAuthChallenge("/api/mcp", () => "Bearer x");
    expect(resolveAuthChallenge("/api/mcp")).toBeDefined();
    expect(resolveAuthChallenge("/api/mcp/sub")).toBeDefined();
    expect(resolveAuthChallenge("/api/mcposeur")).toBeUndefined();
    expect(resolveAuthChallenge("/api/other")).toBeUndefined();
  });

  it("prefers the longest matching prefix", () => {
    registerAuthChallenge("/api", () => "broad");
    registerAuthChallenge("/api/mcp", () => "specific");
    expect(
      resolveAuthChallenge("/api/mcp")!({
        origin: "http://x",
        path: "/api/mcp",
        credentialPresented: false,
      }),
    ).toBe("specific");
    expect(
      resolveAuthChallenge("/api/other")!({
        origin: "http://x",
        path: "/api/other",
        credentialPresented: false,
      }),
    ).toBe("broad");
  });

  it("re-registering a prefix replaces the builder (idempotent)", () => {
    registerAuthChallenge("/api/mcp", () => "v1");
    registerAuthChallenge("/api/mcp", () => "v2");
    expect(
      resolveAuthChallenge("/api/mcp")!({
        origin: "http://x",
        path: "/api/mcp",
        credentialPresented: false,
      }),
    ).toBe("v2");
  });
});

describe("auth-challenge responder", () => {
  beforeEach(() => resetAuthChallenges());

  it("attaches the challenge to a 401 on a matching path", async () => {
    registerAuthChallenge("/api/mcp", ({ origin }) => `Bearer o=${origin}`);
    const res = await appWith(401).request("http://inst.test/api/mcp");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer o=http://localhost:3000");
  });

  it("forwards the request path to the builder (per-resource challenge under a prefix)", async () => {
    // A prefix-registered builder derives a per-resource value (e.g. the
    // per-org MCP PRM URL) from the concrete request path, not just the prefix.
    registerAuthChallenge("/api/mcp/o", ({ path }) => `Bearer p=${path}`);
    const res = await appWith(401).request("http://inst.test/api/mcp/o/org-123");
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer p=/api/mcp/o/org-123");
  });

  it("tells the builder whether a bearer credential was presented", async () => {
    registerAuthChallenge(
      "/api/mcp",
      ({ credentialPresented }) => `Bearer presented=${credentialPresented}`,
    );
    const challengeOf = async (headers: Record<string, string>) =>
      (await appWith(401).request("http://inst.test/api/mcp", { headers })).headers.get(
        "WWW-Authenticate",
      );
    expect(await challengeOf({ Authorization: "Bearer refused" })).toBe("Bearer presented=true");
    expect(await challengeOf({})).toBe("Bearer presented=false");
    // Another scheme is no bearer credential (RFC 6750 §3.1).
    expect(await challengeOf({ Authorization: "Basic eDp5" })).toBe("Bearer presented=false");
  });

  it("falls back to the generic challenge when the matched builder declines", async () => {
    // A resource that cannot name itself for this request (e.g. a path under
    // its prefix carrying no resource id) returns undefined; the 401 still owes
    // the client an RFC 6750 §3 challenge.
    registerAuthChallenge("/api/mcp", () => undefined);
    const res = await appWith(401).request("http://inst.test/api/mcp");
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it("adds nothing to a 403, whose status does not say a wider token would lift it", async () => {
    registerAuthChallenge("/api/mcp", () => "Bearer x");
    const res = await appWith(403).request("http://inst.test/api/mcp");
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
  });

  it("keeps the challenge a handler set on its own 403", async () => {
    registerAuthChallenge("/api/mcp", () => "Bearer x");
    const res = await appWith(403, "Bearer step-up").request("http://inst.test/api/mcp");
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer step-up");
  });

  it("does not touch other responses", async () => {
    registerAuthChallenge("/api/mcp", () => "Bearer x");
    const res = await appWith(200).request("http://inst.test/api/mcp");
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
  });

  it("falls back to the generic Bearer challenge on an unmatched 401 path", async () => {
    // RFC 6750 §3 — a 401 from a bearer-protected API MUST carry a
    // WWW-Authenticate challenge even when no resource registered a richer
    // one. The registered builder still wins on its own prefix.
    registerAuthChallenge("/api/mcp", () => "Bearer x");
    const res = await appWith(401).request("http://inst.test/api/other");
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it("never overwrites a challenge a handler already set", async () => {
    registerAuthChallenge("/api/mcp", () => "Bearer registry");
    const res = await appWith(401, "Bearer handler-set").request("http://inst.test/api/mcp");
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer handler-set");
  });

  it("emits the bare generic Bearer challenge on 401 when the registry is empty", async () => {
    const res = await appWith(401).request("http://inst.test/api/mcp");
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  it('generic fallback uses error="invalid_token" when a credential was presented', async () => {
    // RFC 6750 §3.1 — when the request carried a credential that failed
    // validation, the challenge names the error; a credential-less request
    // gets the bare scheme (error codes SHOULD be omitted in that case).
    const res = await appWith(401).request("http://inst.test/api/other", {
      headers: { Authorization: "Bearer apst_invalid" },
    });
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer error="invalid_token"');
  });

  it("leaves a relayed upstream 401 without a platform challenge", async () => {
    const app = new Hono<AppEnv>();
    app.use("*", authChallengeResponder());
    app.use("*", proxyStatusMarker());
    app.all("*", (c) => {
      c.header("Proxy-Status", relayedProxyStatus(401));
      return c.body("upstream says no", 401);
    });
    const res = await app.request("http://inst.test/api/credential-proxy/proxy", {
      headers: { Authorization: "Bearer apst_valid" },
    });
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
    expect(res.headers.get("Proxy-Status")).toBe("appstrate; received-status=401");
  });

  it("still challenges a 401 the proxy produced itself", async () => {
    const app = new Hono<AppEnv>();
    app.use("*", authChallengeResponder());
    app.use("*", proxyStatusMarker());
    app.all("*", (c) => c.body("no", 401));
    const res = await app.request("http://inst.test/api/credential-proxy/proxy", {
      headers: { Authorization: "Bearer apst_invalid" },
    });
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer error="invalid_token"');
    expect(res.headers.get("Proxy-Status")).toBe("appstrate; error=proxy_internal_response");
  });
});

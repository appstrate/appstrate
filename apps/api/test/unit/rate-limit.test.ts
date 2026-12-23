// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach, beforeAll, afterAll } from "bun:test";
import { Hono } from "hono";
import type { Context } from "hono";
import { _resetCacheForTesting } from "@appstrate/env";
import type { AppEnv } from "../../src/types/index.ts";
import {
  rateLimit,
  rateLimitAgentLaunch,
  rateLimitByIp,
  rateLimitByBearer,
  rateLimitMcp,
  resetRateLimiters,
} from "../../src/middleware/rate-limit.ts";
import { SCOPED_PACKAGE_ROUTE } from "../../src/routes/scoped-package-route.ts";
import { requestId } from "../../src/middleware/request-id.ts";
import { errorHandler } from "../../src/middleware/error-handler.ts";
import { resetClientIpCache } from "../../src/lib/client-ip.ts";
import { flushRedis } from "../helpers/redis.ts";
import { signRunToken } from "../../src/lib/run-token.ts";

// `rateLimitByIp` derives the key from `getClientIp(c)` which honors
// `X-Forwarded-For` / `X-Real-IP` only when `TRUST_PROXY > 0`. Hono's
// in-process `app.request()` has no real socket, so without a trust-proxy
// hop the resolver falls back to `"unknown"` for every call and tests
// that assert per-IP differentiation ("different IPs have separate
// limits") can never pass. Pin TRUST_PROXY=1 for the duration of this
// suite and restore the previous value on teardown.
const SNAPSHOT_TRUST_PROXY = process.env.TRUST_PROXY;
beforeAll(() => {
  process.env.TRUST_PROXY = "1";
  _resetCacheForTesting();
  resetClientIpCache();
});
afterAll(() => {
  if (SNAPSHOT_TRUST_PROXY === undefined) {
    delete process.env.TRUST_PROXY;
  } else {
    process.env.TRUST_PROXY = SNAPSHOT_TRUST_PROXY;
  }
  _resetCacheForTesting();
  resetClientIpCache();
});

function createApp() {
  const app = new Hono<AppEnv>();
  app.onError(errorHandler);
  app.use("*", requestId());
  return app;
}

describe("rateLimit (authenticated)", () => {
  beforeEach(async () => {
    resetRateLimiters();
    await flushRedis();
  });

  it("allows requests within the limit", async () => {
    const app = createApp();
    app.use("/test", async (c, next) => {
      c.set("user", { id: "user-1", email: "test@test.com", name: "Test" });
      return rateLimit(5)(c, next);
    });
    app.get("/test", (c) => c.json({ ok: true }));

    const res = await app.request("/test");
    expect(res.status).toBe(200);
  });

  it("sets IETF RateLimit structured header on success", async () => {
    const app = createApp();
    app.use("/test", async (c, next) => {
      c.set("user", { id: "user-ietf", email: "test@test.com", name: "Test" });
      return rateLimit(10)(c, next);
    });
    app.get("/test", (c) => c.json({ ok: true }));

    const res = await app.request("/test");
    expect(res.status).toBe(200);

    const rl = res.headers.get("RateLimit");
    expect(rl).toBeDefined();
    expect(rl).toContain("limit=10");
    expect(rl).toContain("remaining=");
    expect(rl).toContain("reset=");

    const policy = res.headers.get("RateLimit-Policy");
    expect(policy).toBe("10;w=60");
  });

  it("returns 429 when limit exceeded", async () => {
    const app = createApp();
    app.use("/test", async (c, next) => {
      c.set("user", { id: "user-limit", email: "test@test.com", name: "Test" });
      return rateLimit(2)(c, next);
    });
    app.get("/test", (c) => c.json({ ok: true }));

    await app.request("/test");
    await app.request("/test");

    const res = await app.request("/test");
    expect(res.status).toBe(429);
    const body = (await res.json()) as any;
    expect(body.code).toBe("rate_limited");
    expect(body.detail).toContain("Too many requests");
    expect(body.retry_after).toBe(Number(res.headers.get("Retry-After")));
    expect(body).not.toHaveProperty("retryAfter");
  });

  it("returns IETF headers and Retry-After on 429", async () => {
    const app = createApp();
    app.use("/test", async (c, next) => {
      c.set("user", { id: "user-ietf-429", email: "test@test.com", name: "Test" });
      return rateLimit(1)(c, next);
    });
    app.get("/test", (c) => c.json({ ok: true }));

    await app.request("/test");
    const res = await app.request("/test");
    expect(res.status).toBe(429);

    expect(res.headers.get("Retry-After")).toBeDefined();

    const rl = res.headers.get("RateLimit");
    expect(rl).toBeDefined();
    expect(rl).toContain("limit=1");
    expect(rl).toContain("remaining=0");

    const policy = res.headers.get("RateLimit-Policy");
    expect(policy).toBe("1;w=60");
  });

  it("uses apiKeyId as identity when present", async () => {
    const app = createApp();
    app.use("/test", async (c, next) => {
      c.set("user", { id: "user-1", email: "test@test.com", name: "Test" });
      c.set("apiKeyId", "key-429");
      return rateLimit(2)(c, next);
    });
    app.get("/test", (c) => c.json({ ok: true }));

    await app.request("/test");
    await app.request("/test");
    const res = await app.request("/test");
    expect(res.status).toBe(429);
  });

  it("different users have separate rate limits", async () => {
    const app = createApp();
    let userId = "user-a";
    app.use("/test", async (c, next) => {
      c.set("user", { id: userId, email: "test@test.com", name: "Test" });
      return rateLimit(1)(c, next);
    });
    app.get("/test", (c) => c.json({ ok: true }));

    const res1 = await app.request("/test");
    expect(res1.status).toBe(200);

    userId = "user-b";
    const res2 = await app.request("/test");
    expect(res2.status).toBe(200);
  });
});

describe("per-endpoint buckets", () => {
  beforeEach(async () => {
    resetRateLimiters();
    await flushRedis();
  });

  // The limiter keys on the matched ROUTE PATTERN, so two patterns bound to
  // the same handler would be two buckets and a client alternating between
  // them would get double the declared budget. Nothing registers a second
  // spelling any more (the `/api/documents…` aliases were removed with #1177),
  // but the pattern key must still not fold DIFFERENT endpoints together:
  // `/api/files` and `/api/files/:id` stay separate.
  it("keeps distinct endpoints in distinct buckets", async () => {
    const app = createApp();
    app.use("*", async (c, next) => {
      c.set("user", { id: "user-distinct", email: "test@test.com", name: "Test" });
      return next();
    });
    const files = new Hono<AppEnv>();
    const handler = (c: Context<AppEnv>) => c.json({ ok: true });
    files.get("/files", rateLimit(1), handler);
    files.get("/files/:id", rateLimit(1), handler);
    app.route("/api", files);

    expect((await app.request("/api/files")).status).toBe(200);
    expect((await app.request("/api/files/file_1")).status).toBe(200);
  });
});

describe("rateLimitAgentLaunch", () => {
  beforeEach(async () => {
    resetRateLimiters();
    await flushRedis();
  });

  it("spends one bucket with `rateLimit(20)` on the agent route, whichever route it guards", async () => {
    const app = createApp();
    app.use("*", async (c, next) => {
      c.set("user", { id: c.req.header("x-user")!, email: "test@test.com", name: "Test" });
      await next();
    });
    const router = new Hono<AppEnv>();
    router.post(`/agents/${SCOPED_PACKAGE_ROUTE}/run`, rateLimit(20), (c) => c.json({ ok: true }));
    router.post(
      "/elsewhere",
      rateLimitAgentLaunch((c) => c.req.header("x-agent")!),
      (c) => c.json({ ok: true }),
    );
    app.route("/api", router);
    const post = async (path: string, { user = "launcher", agent = "@acme/agent" } = {}) =>
      (await app.request(path, { method: "POST", headers: { "x-user": user, "x-agent": agent } }))
        .status;

    for (let i = 0; i < 10; i++) {
      expect(await post("/api/agents/@acme/agent/run")).toBe(200);
      expect(await post("/api/elsewhere")).toBe(200);
    }
    expect(await post("/api/elsewhere")).toBe(429);
    expect(await post("/api/agents/@acme/agent/run")).toBe(429);
    expect(await post("/api/elsewhere", { user: "someone-else" })).toBe(200);
    expect(await post("/api/elsewhere", { agent: "@acme/other" })).toBe(200);
  });
});

describe("rateLimitByIp", () => {
  beforeEach(async () => {
    resetRateLimiters();
    await flushRedis();
  });

  it("allows requests within the limit", async () => {
    const app = createApp();
    app.use("/public", rateLimitByIp(5));
    app.get("/public", (c) => c.json({ ok: true }));

    const res = await app.request("/public", {
      headers: { "X-Forwarded-For": "1.2.3.4" },
    });
    expect(res.status).toBe(200);
  });

  it("sets IETF RateLimit headers on success", async () => {
    const app = createApp();
    app.use("/public", rateLimitByIp(10));
    app.get("/public", (c) => c.json({ ok: true }));

    const res = await app.request("/public", {
      headers: { "X-Forwarded-For": "99.99.99.99" },
    });
    expect(res.status).toBe(200);

    const rl = res.headers.get("RateLimit");
    expect(rl).toBeDefined();
    expect(rl).toContain("limit=10");

    expect(res.headers.get("RateLimit-Policy")).toBe("10;w=60");
    expect(res.headers.get("X-RateLimit-Remaining")).toBeDefined();
  });

  it("returns 429 when IP limit exceeded", async () => {
    const app = createApp();
    app.use("/public", rateLimitByIp(2));
    app.get("/public", (c) => c.json({ ok: true }));

    const headers = { "X-Forwarded-For": "5.6.7.8" };
    await app.request("/public", { headers });
    await app.request("/public", { headers });
    const res = await app.request("/public", { headers });
    expect(res.status).toBe(429);
  });

  it("uses x-real-ip fallback when x-forwarded-for missing", async () => {
    const app = createApp();
    app.use("/public", rateLimitByIp(2));
    app.get("/public", (c) => c.json({ ok: true }));

    const headers = { "X-Real-Ip": "10.0.0.1" };
    await app.request("/public", { headers });
    await app.request("/public", { headers });
    const res = await app.request("/public", { headers });
    expect(res.status).toBe(429);
  });

  it("different IPs have separate limits", async () => {
    const app = createApp();
    app.use("/public", rateLimitByIp(1));
    app.get("/public", (c) => c.json({ ok: true }));

    const res1 = await app.request("/public", {
      headers: { "X-Forwarded-For": "11.11.11.11" },
    });
    expect(res1.status).toBe(200);

    const res2 = await app.request("/public", {
      headers: { "X-Forwarded-For": "22.22.22.22" },
    });
    expect(res2.status).toBe(200);
  });
});

describe("rateLimitByBearer", () => {
  beforeEach(async () => {
    resetRateLimiters();
    await flushRedis();
  });

  it("allows requests within limit", async () => {
    const app = createApp();
    app.use("/internal", rateLimitByBearer(5));
    app.get("/internal", (c) => c.json({ ok: true }));

    const res = await app.request("/internal", {
      headers: { Authorization: "Bearer run_abc123.hmac" },
    });
    expect(res.status).toBe(200);
  });

  it("returns 429 when limit exceeded", async () => {
    const app = createApp();
    app.use("/internal", rateLimitByBearer(2));
    app.get("/internal", (c) => c.json({ ok: true }));

    const headers = { Authorization: "Bearer run_def456.hmac" };
    await app.request("/internal", { headers });
    await app.request("/internal", { headers });
    const res = await app.request("/internal", { headers });
    expect(res.status).toBe(429);
  });

  it("extracts run ID from token for keying", async () => {
    const app = createApp();
    app.use("/internal", rateLimitByBearer(1));
    app.get("/internal", (c) => c.json({ ok: true }));

    const res1 = await app.request("/internal", {
      headers: { Authorization: `Bearer ${signRunToken("run_111")}` },
    });
    expect(res1.status).toBe(200);

    const res2 = await app.request("/internal", {
      headers: { Authorization: `Bearer ${signRunToken("run_222")}` },
    });
    expect(res2.status).toBe(200);
  });

  it("keys on the VERIFIED run id — forged tokens cannot spend a real run's budget", async () => {
    const app = createApp();
    app.use("/internal", rateLimitByBearer(2));
    app.get("/internal", (c) => c.json({ ok: true }));

    for (let i = 0; i < 3; i++) {
      await app.request("/internal", { headers: { Authorization: "Bearer run_victim.forged" } });
    }
    const real = await app.request("/internal", {
      headers: { Authorization: `Bearer ${signRunToken("run_victim")}` },
    });
    expect(real.status).toBe(200);
  });

  it("keys a lowercase `bearer` scheme the same as `Bearer` (RFC 9110 §11.4)", async () => {
    const app = createApp();
    app.use("/internal", rateLimitByBearer(1));
    app.get("/internal", (c) => c.json({ ok: true }));

    const first = await app.request("/internal", {
      headers: { Authorization: `Bearer ${signRunToken("run_333")}` },
    });
    expect(first.status).toBe(200);

    // Same token, non-canonical scheme — must land in the SAME bucket,
    // not a fresh `unknown` one that would hand out extra budget.
    const second = await app.request("/internal", {
      headers: { Authorization: `bearer ${signRunToken("run_333")}` },
    });
    expect(second.status).toBe(429);
  });
});

describe("rateLimitMcp", () => {
  beforeEach(async () => {
    resetRateLimiters();
    await flushRedis();
  });

  it("emits IETF RateLimit headers carrying the configured limit", async () => {
    const app = createApp();
    app.use("/api/mcp/o/org-1", async (c, next) => {
      c.set("apiKeyId", "key-1");
      return rateLimitMcp(7)(c, next);
    });
    app.post("/api/mcp/o/org-1", (c) => c.json({ ok: true }));

    const res = await app.request("/api/mcp/o/org-1", { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.headers.get("RateLimit")).toContain("limit=7");
  });

  it("returns 429 with Retry-After once the limit is spent", async () => {
    const app = createApp();
    app.use("/api/mcp/o/org-1", async (c, next) => {
      c.set("apiKeyId", "key-burst");
      return rateLimitMcp(2)(c, next);
    });
    app.post("/api/mcp/o/org-1", (c) => c.json({ ok: true }));

    await app.request("/api/mcp/o/org-1", { method: "POST" });
    await app.request("/api/mcp/o/org-1", { method: "POST" });
    const res = await app.request("/api/mcp/o/org-1", { method: "POST" });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).not.toBeNull();
  });

  // The key is `mcp:<identity>` with NO method/path component — unlike
  // `rateLimit`, whose key embeds `${method}:${path}`. One envelope is one
  // point wherever it is posted, so a caller cannot buy extra budget by
  // switching org path. Swapping this middleware for `rateLimit` makes the
  // second request 200 and fails here.
  it("keys one bucket across MCP paths, not one per path", async () => {
    const app = createApp();
    app.use("/api/mcp/*", async (c, next) => {
      c.set("apiKeyId", "key-shared");
      return rateLimitMcp(1)(c, next);
    });
    app.post("/api/mcp/o/org-a", (c) => c.json({ ok: true }));
    app.post("/api/mcp/o/org-b", (c) => c.json({ ok: true }));

    const first = await app.request("/api/mcp/o/org-a", { method: "POST" });
    expect(first.status).toBe(200);
    const second = await app.request("/api/mcp/o/org-b", { method: "POST" });
    expect(second.status).toBe(429);
  });

  // MCP access is grantable to API keys, dashboard sessions AND OIDC
  // end-users, so the resolver walks apiKey → endUser → user → IP. Each rung
  // must produce a DISTINCT bucket: a rung that collapsed into the one below
  // would let one caller spend another's budget, and a rung that resolved to
  // `undefined` would put every such caller in one shared bucket.
  it("gives each identity rung its own bucket", async () => {
    const app = createApp();
    app.post("/api/mcp/o/org-1", (c) => c.json({ ok: true }));

    const call = async (seed: (c: Context<AppEnv>) => void) => {
      const scoped = createApp();
      scoped.use("/api/mcp/o/org-1", async (c, next) => {
        seed(c);
        return rateLimitMcp(1)(c, next);
      });
      scoped.post("/api/mcp/o/org-1", (c) => c.json({ ok: true }));
      return scoped.request("/api/mcp/o/org-1", { method: "POST" });
    };

    // Same literal id at three different rungs — namespaced, so three buckets.
    expect((await call((c) => c.set("apiKeyId", "same-id"))).status).toBe(200);
    expect(
      (await call((c) => c.set("endUser", { id: "same-id", spaceId: "space-1" }))).status,
    ).toBe(200);
    expect(
      (await call((c) => c.set("user", { id: "same-id", email: "u@t.io", name: "U" }))).status,
    ).toBe(200);

    // Fourth call re-uses the FIRST rung's identity: its single point is gone.
    expect((await call((c) => c.set("apiKeyId", "same-id"))).status).toBe(429);
  });

  it("falls back to the client IP when no identity is resolved", async () => {
    const app = createApp();
    app.use("/api/mcp/o/org-1", rateLimitMcp(1));
    app.post("/api/mcp/o/org-1", (c) => c.json({ ok: true }));

    const from = (ip: string) =>
      app.request("/api/mcp/o/org-1", {
        method: "POST",
        headers: { "X-Forwarded-For": ip },
      });

    expect((await from("203.0.113.1")).status).toBe(200);
    // A different IP must NOT inherit the first one's spent budget — that is
    // what a resolver keying on `undefined` would do.
    expect((await from("203.0.113.2")).status).toBe(200);
    expect((await from("203.0.113.1")).status).toBe(429);
  });
});

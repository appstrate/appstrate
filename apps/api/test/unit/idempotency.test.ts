// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../src/types/index.ts";
import { idempotency } from "../../src/middleware/idempotency.ts";
import { requestId } from "../../src/middleware/request-id.ts";
import { errorHandler } from "../../src/middleware/error-handler.ts";
import { conflict } from "../../src/lib/errors.ts";
import { getCache } from "../../src/infra/index.ts";
import { idempotencyPrincipal } from "../../src/lib/idempotency.ts";
import { flushRedis } from "../helpers/redis.ts";

let callCount = 0;

function createApp() {
  const app = new Hono<AppEnv>();
  app.onError(errorHandler);
  app.use("*", requestId());
  // The caller is read from test headers, so one app serves several principals.
  app.use("*", async (c, next) => {
    c.set("user", { id: c.req.header("X-Test-User") ?? "u1", email: "t@t.com", name: "T" });
    c.set("orgId", "org-1");
    c.set("authMethod", c.req.header("X-Test-Auth-Method") ?? "session");
    c.set("apiKeyId", c.req.header("X-Test-Api-Key") ?? null);
    const clientId = c.req.header("X-Test-Client");
    if (clientId) c.set("authExtra", { clientId });
    const endUserId = c.req.header("X-Test-End-User");
    if (endUserId) c.set("endUser", { id: endUserId, spaceId: "spc-1" });
    return next();
  });
  app.post("/test", idempotency(), async (c) => {
    callCount++;
    const body = await c.req.json<{ name: string }>();
    return c.json({ ok: true, name: body.name, callCount }, 201);
  });
  app.post("/test-500", idempotency(), async () => {
    callCount++;
    throw new Error("server error");
  });
  // A refusal over state the caller can change: the first call refuses, a retry succeeds.
  app.post("/test-refused", idempotency(), async (c) => {
    callCount++;
    if (callCount === 1) throw conflict("not_ready_yet", "Connect first");
    return c.json({ ok: true, callCount }, 201);
  });
  // The response keeps `secret`; what is stored (and replayed) does not.
  const storedBody = ({ secret: _secret, ...rest }: Record<string, unknown>) => rest;
  app.post("/test-stored", idempotency({ storedBody }), async (c) => {
    callCount++;
    return c.json({ ok: true, secret: "link", callCount }, 201);
  });
  app.post("/test-stored-text", idempotency({ storedBody }), async (c) => {
    callCount++;
    return c.text("created, not JSON", 201);
  });
  return app;
}

function post(
  app: Hono<AppEnv>,
  path: string,
  body: object,
  idempotencyKey?: string,
  caller: Record<string, string> = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...caller };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  return app.request(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("idempotency middleware", () => {
  beforeEach(async () => {
    await flushRedis();
    callCount = 0;
  });

  it("passes through when no Idempotency-Key header", async () => {
    const app = createApp();
    const res = await post(app, "/test", { name: "Alice" });
    expect(res.status).toBe(201);
    expect(callCount).toBe(1);
  });

  it("executes normally on first request with key", async () => {
    const app = createApp();
    const res = await post(app, "/test", { name: "Alice" }, "key-1");
    expect(res.status).toBe(201);
    const body = (await res.json()) as { ok: boolean; callCount: number };
    expect(body.ok).toBe(true);
    expect(callCount).toBe(1);
  });

  it("replays cached response on second request with same key and body", async () => {
    const app = createApp();

    const res1 = await post(app, "/test", { name: "Alice" }, "key-2");
    expect(res1.status).toBe(201);
    expect(callCount).toBe(1);

    const res2 = await post(app, "/test", { name: "Alice" }, "key-2");
    expect(res2.status).toBe(201);
    expect(res2.headers.get("Idempotent-Replayed")).toBe("true");
    expect(callCount).toBe(1); // handler NOT called again

    const body2 = (await res2.json()) as { ok: boolean; callCount: number };
    expect(body2.ok).toBe(true);
    expect(body2.callCount).toBe(1); // snapshot from first call
  });

  it("returns 422 when same key but different body", async () => {
    const app = createApp();

    await post(app, "/test", { name: "Alice" }, "key-3");

    const res2 = await post(app, "/test", { name: "Bob" }, "key-3");
    expect(res2.status).toBe(422);
    const body = (await res2.json()) as { code: string };
    expect(body.code).toBe("idempotency_conflict");
  });

  it("refuses cached operations without request identity without executing again", async () => {
    const app = createApp();
    for (const status of ["processing", "completed"]) {
      const key = `unbound-${status}`;
      const principal = idempotencyPrincipal({
        authMethod: "session",
        apiKeyId: null,
        clientId: null,
        actor: { type: "user", id: "u1" },
      });
      const cacheKey = `idem:org-1:_org:${principal}:${key}`;
      const stored = JSON.stringify({ status, bodyHash: "body-only", body: "{}", statusCode: 201 });
      await (await getCache()).set(cacheKey, stored, { ttlSeconds: 60 });
      const res = await post(app, "/test", { name: "Alice" }, key);
      expect(res.status).toBe(422);
      expect(callCount).toBe(0);
      expect(await (await getCache()).get(cacheKey)).toBe(stored);
    }
  });

  it("never replays a key to another principal: each one executes its own request", async () => {
    const app = createApp();
    const callers: Record<string, string>[] = [
      {},
      { "X-Test-User": "u2" },
      { "X-Test-Auth-Method": "api_key", "X-Test-Api-Key": "key-a" },
      { "X-Test-Auth-Method": "api_key", "X-Test-Api-Key": "key-b" },
      { "X-Test-Auth-Method": "api_key", "X-Test-Api-Key": "key-a", "X-Test-End-User": "eu_1" },
      { "X-Test-Auth-Method": "api_key", "X-Test-Api-Key": "key-a", "X-Test-End-User": "eu_2" },
      { "X-Test-Auth-Method": "oauth2-dashboard", "X-Test-Client": "client-a" },
      { "X-Test-Auth-Method": "oauth2-dashboard", "X-Test-Client": "client-b" },
    ];
    const first: number[] = [];
    for (const caller of callers) {
      const res = await post(app, "/test", { name: "Alice" }, "shared-key", caller);
      expect(res.status).toBe(201);
      expect(res.headers.get("Idempotent-Replayed")).toBeNull();
      first.push(((await res.json()) as { callCount: number }).callCount);
    }
    expect(first).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // The same principal still gets its own stored response back.
    for (const [i, caller] of callers.entries()) {
      const res = await post(app, "/test", { name: "Alice" }, "shared-key", caller);
      expect(res.headers.get("Idempotent-Replayed")).toBe("true");
      expect(((await res.json()) as { callCount: number }).callCount).toBe(first[i]!);
    }
    expect(callCount).toBe(callers.length);
  });

  it("rejects key longer than 255 chars with 400", async () => {
    const app = createApp();
    const longKey = "a".repeat(256);
    const res = await post(app, "/test", { name: "Alice" }, longKey);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("invalid_idempotency_key");
  });

  it("validates key length at 255 boundary (exactly 255 is OK)", async () => {
    const app = createApp();
    const key255 = "a".repeat(255);
    const res = await post(app, "/test", { name: "Alice" }, key255);
    expect(res.status).toBe(201);
  });

  it("stores a JSON-object body as `storedBody` rewrites it", async () => {
    const app = createApp();

    const res1 = await post(app, "/test-stored", { name: "Alice" }, "key-stored");
    expect(res1.status).toBe(201);
    expect(await res1.json()).toEqual({ ok: true, secret: "link", callCount: 1 });

    const res2 = await post(app, "/test-stored", { name: "Alice" }, "key-stored");
    expect(res2.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await res2.json()).toEqual({ ok: true, callCount: 1 });
    expect(callCount).toBe(1);
  });

  // The handler has already committed: a body `storedBody` cannot read must not become a 500.
  it("stores any other body unchanged, never failing the committed response", async () => {
    const app = createApp();

    const res1 = await post(app, "/test-stored-text", { name: "Alice" }, "key-text");
    expect(res1.status).toBe(201);
    expect(await res1.text()).toBe("created, not JSON");

    const res2 = await post(app, "/test-stored-text", { name: "Alice" }, "key-text");
    expect(res2.status).toBe(201);
    expect(res2.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await res2.text()).toBe("created, not JSON");
    expect(callCount).toBe(1);
  });

  it("stores no refusal: a retry with the same key runs again", async () => {
    const app = createApp();

    const refused = await post(app, "/test-refused", { name: "Alice" }, "key-4xx");
    expect(refused.status).toBe(409);

    const retry = await post(app, "/test-refused", { name: "Alice" }, "key-4xx");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("Idempotent-Replayed")).toBeNull();
    expect(callCount).toBe(2);

    const replay = await post(app, "/test-refused", { name: "Alice" }, "key-4xx");
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(callCount).toBe(2);
  });

  it("releases lock on 5xx so retry is possible", async () => {
    const app = createApp();

    const res1 = await post(app, "/test-500", { name: "Alice" }, "key-5xx");
    expect(res1.status).toBe(500);
    expect(callCount).toBe(1);

    // Second request should execute again (lock released)
    const res2 = await post(app, "/test-500", { name: "Alice" }, "key-5xx");
    expect(res2.status).toBe(500);
    expect(callCount).toBe(2);
  });
});

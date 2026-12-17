// SPDX-License-Identifier: Apache-2.0

/**
 * `requestDone()` (`middleware/request-done.ts`) in isolation: which responses announce
 * `request_done`, and that `Appstrate-Echo` is set exactly when the announcement went out.
 * The end-to-end path (real NOTIFY, ordering on the feed) is
 * `integration/routes/realtime-change-feed.test.ts`.
 */

import { describe, it, expect, mock } from "bun:test";
import { Hono } from "hono";
import {
  requestDone,
  ECHO_HEADER,
  type NotifyRequestDone,
} from "../../src/middleware/request-done.ts";
import { errorHandler } from "../../src/middleware/error-handler.ts";
import { notFound } from "../../src/lib/errors.ts";
import type { AppEnv } from "../../src/types/index.ts";

function harness(notify: NotifyRequestDone, authMethod = "session") {
  const app = new Hono<AppEnv>();
  app.onError(errorHandler);
  app.use("*", async (c, next) => {
    c.set("requestId", "req_test");
    c.set("authMethod", authMethod);
    c.set("user", { id: "user-1", email: "u@test.com", name: "U" });
    await next();
  });
  app.use("/api/*", requestDone(notify));
  app.post("/api/things", (c) => c.json({ ok: true }, 201));
  app.get("/api/things", (c) => c.json({ ok: true }));
  app.delete("/api/things/missing", () => {
    throw notFound("nope");
  });
  app.post("/api/auth/sign-in", (c) => c.json({ ok: true }));
  app.post("/api/realtime/anything", (c) => c.json({ ok: true }));
  return app;
}

describe("requestDone middleware", () => {
  it("announces a session mutation below 400 and sets the echo header", async () => {
    const notify = mock<NotifyRequestDone>(async () => {});
    const res = await harness(notify).request("/api/things", { method: "POST" });
    expect(res.status).toBe(201);
    expect(notify).toHaveBeenCalledWith({ request_id: "req_test", user_id: "user-1" });
    expect(res.headers.get(ECHO_HEADER)).toBe("request_done");
  });

  it("announces nothing for a read, a refusal, another credential or an excluded path", async () => {
    const notify = mock<NotifyRequestDone>(async () => {});
    const app = harness(notify);
    const responses = [
      await app.request("/api/things"),
      await app.request("/api/things/missing", { method: "DELETE" }),
      await harness(notify, "api_key").request("/api/things", { method: "POST" }),
      await app.request("/api/auth/sign-in", { method: "POST" }),
      await app.request("/api/realtime/anything", { method: "POST" }),
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 404, 201, 200, 200]);
    expect(notify).not.toHaveBeenCalled();
    for (const res of responses) expect(res.headers.get(ECHO_HEADER)).toBeNull();
  });

  it("answers without the echo header when the notify fails", async () => {
    const notify = mock<NotifyRequestDone>(async () => {
      throw new Error("listen connection down");
    });
    const res = await harness(notify).request("/api/things", { method: "POST" });
    expect(res.status).toBe(201);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(res.headers.get(ECHO_HEADER)).toBeNull();
  });
});

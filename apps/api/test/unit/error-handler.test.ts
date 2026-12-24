// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { setCookie, deleteCookie } from "hono/cookie";
import type { AppEnv } from "../../src/types/index.ts";
import { requestId } from "../../src/middleware/request-id.ts";
import { errorHandler } from "../../src/middleware/error-handler.ts";
import { bodyLimit } from "../../src/middleware/body-limit.ts";
import {
  _resetShutdownGateForTesting,
  beginShutdownDrain,
  shutdownGate,
} from "../../src/middleware/shutdown-gate.ts";
import type { Logger } from "@appstrate/core/logger";
import { z } from "zod";
import {
  ApiError,
  invalidRequest,
  forbidden,
  notFound,
  unauthorized,
  conflict,
  gone,
  parseBody,
  validationFailed,
} from "../../src/lib/errors.ts";

function createApp() {
  const app = new Hono<AppEnv>();
  app.onError(errorHandler);
  app.use("*", requestId());
  return app;
}

describe("errorHandler middleware", () => {
  it("catches ApiError and returns application/problem+json", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw invalidRequest("Missing name field", "name");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toContain("application/problem+json");

    const body = (await res.json()) as any;
    expect(body.type).toBe("https://docs.appstrate.dev/errors/invalid-request");
    expect(body.title).toBe("Invalid Request");
    expect(body.status).toBe(400);
    expect(body.detail).toBe("Missing name field");
    expect(body.code).toBe("invalid_request");
    expect(body.param).toBe("name");
    expect(typeof body.request_id).toBe("string");
    expect((body.request_id as string).startsWith("req_")).toBe(true);
    expect(body).not.toHaveProperty("requestId");
    expect((body.instance as string).startsWith("urn:appstrate:request:req_")).toBe(true);
  });

  it("parseBody does not double-prefix the field when Zod has a resolved path", async () => {
    // Regression guard: the `param` argument is a FALLBACK for empty paths,
    // not a prefix. Historically callers passed e.g. `parseBody(schema, body,
    // "apiKey")` expecting `body.param === "apiKey"`. Concatenating the arg
    // onto the Zod path would yield `"apiKey.apiKey"` for every such call.
    const app = createApp();
    const schema = z.object({ apiKey: z.string().min(1) });
    app.post("/test", async (c) => {
      parseBody(schema, await c.req.json(), "apiKey");
      return c.json({ ok: true });
    });
    const res = await app.request("/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    const fields = (body.errors as { field: string }[]).map((e) => e.field);
    expect(fields).toContain("apiKey");
    expect(fields).not.toContain("apiKey.apiKey");
  });

  it("parseBody uses the fallback field when Zod reports an empty path", async () => {
    // When the whole body fails to parse (e.g. not an object), Zod's path
    // is empty — the caller-provided `param` acts as the field name so the
    // error still points somewhere meaningful.
    const app = createApp();
    const schema = z.string().min(1);
    app.post("/test", async (c) => {
      parseBody(schema, await c.req.json(), "name");
      return c.json({ ok: true });
    });
    const res = await app.request("/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(123),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    const fields = (body.errors as { field: string }[]).map((e) => e.field);
    expect(fields).toContain("name");
  });

  it("parseBody surfaces every Zod issue in errors[]", async () => {
    const app = createApp();
    const schema = z.object({
      name: z.string(),
      email: z.email(),
      age: z.number().int(),
    });
    app.post("/test", async (c) => {
      const body = await c.req.json();
      parseBody(schema, body);
      return c.json({ ok: true });
    });

    const res = await app.request("/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "not-an-email", age: "oops" }),
    });
    expect(res.status).toBe(400);

    const body = (await res.json()) as any;
    expect(body.code).toBe("validation_failed");
    const errors = body.errors as { field: string; code: string; message: string }[];
    const fields = errors.map((e) => e.field);
    expect(fields).toContain("name");
    expect(fields).toContain("email");
    expect(fields).toContain("age");
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  it("validationFailed helper composes summary and preserves entries", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw validationFailed([
        { field: "a", code: "required", message: "a is required" },
        { field: "b", code: "required", message: "b is required" },
      ]);
    });

    const res = await app.request("/test");
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.code).toBe("validation_failed");
    expect(body.detail).toContain("+1 more");
    expect((body.errors as unknown[]).length).toBe(2);
  });

  it("errors array via ApiError constructor", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw new ApiError({
        status: 400,
        code: "validation_failed",
        title: "Validation Failed",
        detail: "Request validation failed.",
        errors: [
          { field: "name", code: "required", message: "Name is required." },
          { field: "email", code: "invalid_format", message: "Invalid email." },
        ],
      });
    });

    const res = await app.request("/test");
    expect(res.status).toBe(400);

    const body = (await res.json()) as any;
    expect(body.code).toBe("validation_failed");
    expect(Array.isArray(body.errors)).toBe(true);
    const errors = body.errors as { field: string; code: string; message: string }[];
    expect(errors).toHaveLength(2);
    expect(errors[0]!.field).toBe("name");
    expect(errors[1]!.field).toBe("email");
  });

  it("unauthorized returns 401", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw unauthorized("Invalid API key");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(401);
    const body = (await res.json()) as any;
    expect(body.code).toBe("unauthorized");
  });

  it("forbidden returns 403", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw forbidden("Admin access required");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(403);
    const body = (await res.json()) as any;
    expect(body.code).toBe("forbidden");
  });

  it("notFound returns 404", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw notFound("User not found");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.code).toBe("not_found");
  });

  it("conflict returns 409 with custom code", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw conflict("agent_in_use", "Agent has running runs");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.code).toBe("agent_in_use");
  });

  it("gone returns 410 with custom code", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw gone("token_invalid", "This link is no longer valid.");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(410);
    const body = (await res.json()) as any;
    expect(body.code).toBe("token_invalid");
  });

  it("retry_after member included when set", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw new ApiError({
        status: 429,
        code: "rate_limited",
        title: "Rate Limited",
        detail: "Too many requests.",
        retryAfter: 30,
      });
    });

    const res = await app.request("/test");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("30");
    const body = (await res.json()) as any;
    expect(body.retry_after).toBe(30);
    expect(body).not.toHaveProperty("retryAfter");
  });

  it("emits Retry-After from retryAfter on any status, not only 429", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw new ApiError({
        status: 503,
        code: "shutting_down",
        title: "Service Unavailable",
        detail: "Server is shutting down",
        retryAfter: 5,
      });
    });

    const res = await app.request("/test");
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
  });

  it("emits no Retry-After when retryAfter is unset", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw conflict("some_conflict", "Conflict.");
    });

    const res = await app.request("/test");
    expect(res.headers.get("Retry-After")).toBeNull();
  });

  it("merges custom headers from ApiError into response", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw new ApiError({
        status: 429,
        code: "rate_limited",
        title: "Rate Limited",
        detail: "Too many requests.",
        retryAfter: 15,
        headers: {
          "Retry-After": "15",
          RateLimit: "limit=60, remaining=0, reset=15",
          "RateLimit-Policy": "60;w=60",
        },
      });
    });

    const res = await app.request("/test");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("15");
    expect(res.headers.get("RateLimit")).toBe("limit=60, remaining=0, reset=15");
    expect(res.headers.get("RateLimit-Policy")).toBe("60;w=60");
    expect(res.headers.get("Content-Type")).toContain("application/problem+json");
  });

  it("unhandled errors become 500 internal_error", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw new Error("something broke");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(500);
    const body = (await res.json()) as any;
    expect(body.code).toBe("internal_error");
    expect(body.detail).not.toContain("something broke");
  });

  it("type URI uses kebab-case from code", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw new ApiError({
        status: 400,
        code: "invalid_foo_bar",
        title: "Invalid Foo Bar",
        detail: "test",
      });
    });

    const res = await app.request("/test");
    const body = (await res.json()) as any;
    expect(body.type).toBe("https://docs.appstrate.dev/errors/invalid-foo-bar");
  });

  it("preserves Set-Cookie headers attached before the throw", async () => {
    // Regression guard: the auth pipeline calls Hono `deleteCookie`/`setCookie`
    // on the bare context to bury a stale BA cookie, then throws an
    // ApiError. The error handler builds a fresh Response and used to
    // discard everything on `c.res` — which silently lost the cookie clear
    // and let the SPA loop forever between `/login` and `/auth/callback`.
    const app = createApp();
    app.get("/test", (c) => {
      // Two distinct cookies — a real-world auth pipeline would clear
      // multiple BA cookie names (session_token, session_data, …).
      deleteCookie(c, "better-auth.session_token", { path: "/" });
      setCookie(c, "another-cookie", "x", { path: "/", maxAge: 0 });
      throw unauthorized("Invalid or missing session");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(401);
    const native = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.();
    const setCookies = native ?? [res.headers.get("set-cookie") ?? ""].filter(Boolean);
    expect(setCookies.length).toBeGreaterThanOrEqual(2);
    expect(
      setCookies.some(
        (c: string) => /better-auth\.session_token=/i.test(c) && /Max-Age=0/i.test(c),
      ),
    ).toBe(true);
    expect(setCookies.some((c: string) => /another-cookie=/i.test(c) && /Max-Age=0/i.test(c))).toBe(
      true,
    );
  });

  it("request_id in body matches Request-Id header", async () => {
    const app = createApp();
    app.get("/test", () => {
      throw invalidRequest("test");
    });

    const res = await app.request("/test");
    const header = res.headers.get("Request-Id");
    const body = (await res.json()) as any;
    expect(body.request_id).toBe(header);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The cause chain: it must reach the LOG, and it must not reach the BODY.
// ─────────────────────────────────────────────────────────────────────────────

interface LogLine {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  data: Record<string, unknown>;
}

/**
 * A `Logger` that records instead of writing.
 *
 * Injected via `errorHandler`'s third parameter rather than captured off
 * `process.stdout`: `bun test` runs every package in one process, so a global
 * capture buffer also collects what other suites write and fails
 * non-deterministically (issue #1180, enforced by `no-restricted-syntax`).
 */
function recordingLogger(): { lines: LogLine[]; logger: Logger } {
  const lines: LogLine[] = [];
  const at =
    (level: LogLine["level"]) =>
    (msg: string, data?: Record<string, unknown>): void => {
      lines.push({ level, msg, data: data ?? {} });
    };
  return {
    lines,
    logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") },
  };
}

/** An app whose error handler writes into `sink` instead of stdout. */
function createAppWithLogger(sink: Logger) {
  const app = new Hono<AppEnv>();
  app.onError((err, c) => errorHandler(err, c, sink));
  app.use("*", requestId());
  return app;
}

describe("errorHandler cause chain", () => {
  it("puts the whole chain in the log and none of it in the response body", async () => {
    // Delete-to-fail: swap `formatErrorChain(err)` back to `err.message` in the
    // handler and the first assertion fails. `.stack` does not rescue it —
    // V8 builds it at construction and never walks `cause`
    // (packages/core/test/errors.test.ts asserts that directly).
    const { lines, logger: sink } = recordingLogger();
    const app = createAppWithLogger(sink);
    app.get("/test", () => {
      throw new Error("Could not import the package", {
        cause: new Error("Failed to decompress ZIP artifact", {
          cause: new Error("CAUSE_SENTINEL_23505"),
        }),
      });
    });

    const res = await app.request("/test");
    const bodyText = await res.text();

    const line = lines.find((l) => l.msg === "Unhandled error");
    expect(line).toBeDefined();
    expect(line!.level).toBe("error");
    expect(line!.data.error).toBe(
      "Could not import the package: Failed to decompress ZIP artifact: CAUSE_SENTINEL_23505",
    );
    expect(typeof line!.data.requestId).toBe("string");

    // The control, and the half that is a security property rather than a
    // convenience: a `cause` routinely holds SQL constraint names and upstream
    // URLs, and the RFC 9457 body is a public contract.
    expect(res.status).toBe(500);
    expect(bodyText).not.toContain("CAUSE_SENTINEL_23505");
    expect(bodyText).not.toContain("Failed to decompress");
    expect((JSON.parse(bodyText) as { detail: string }).detail).toBe("An internal error occurred");
  });

  it("logs an ApiError's cause without putting it in the problem body", async () => {
    // An ApiError is returned to the client verbatim and never reached the log
    // at all, so a cause threaded onto one had nowhere to go.
    const { lines, logger: sink } = recordingLogger();
    const app = createAppWithLogger(sink);
    app.get("/test", () => {
      throw new ApiError({
        status: 400,
        code: "delete_failed",
        title: "Bad Request",
        detail: "Failed to delete organization",
        cause: new Error("APIERROR_CAUSE_SENTINEL"),
      });
    });

    const res = await app.request("/test");
    expect(res.status).toBe(400);
    const bodyText = await res.text();

    const line = lines.find((l) => l.msg === "Request failed");
    expect(line).toBeDefined();
    // Error level even though the client sees a 400: the cause is only there
    // because the server caught something it did not expect.
    expect(line!.level).toBe("error");
    expect(line!.data.error).toBe("Failed to delete organization: APIERROR_CAUSE_SENTINEL");
    expect(line!.data.code).toBe("delete_failed");
    expect(line!.data.status).toBe(400);

    expect(bodyText).not.toContain("APIERROR_CAUSE_SENTINEL");
    expect((JSON.parse(bodyText) as { detail: string }).detail).toBe(
      "Failed to delete organization",
    );
  });

  it("emits no log line for an ApiError with no cause", async () => {
    // Delete-to-fail: drop the `err.cause !== undefined` guard and every
    // routine 404 starts writing a line. Cheapness on the happy path is the
    // point — that path is most of the traffic.
    const { lines, logger: sink } = recordingLogger();
    const app = createAppWithLogger(sink);
    app.get("/test", () => {
      throw notFound("Agent not found");
    });

    const res = await app.request("/test");
    expect(res.status).toBe(404);
    expect(lines).toHaveLength(0);
  });

  it("terminates on a cyclic cause chain", async () => {
    // Delete-to-fail: with the cycle guard removed this never returns and the
    // suite times out. The production symptom is a wedged request worker, not
    // a malformed log line.
    const a = new Error("cycle-a");
    const b = new Error("cycle-b", { cause: a });
    (a as { cause?: unknown }).cause = b;

    const { lines, logger: sink } = recordingLogger();
    const app = createAppWithLogger(sink);
    app.get("/test", () => {
      throw b;
    });

    const res = await app.request("/test");
    expect(res.status).toBe(500);
    await res.text();
    expect(lines.find((l) => l.msg === "Unhandled error")!.data.error).toBe(
      "cycle-b: cycle-a: [circular cause]",
    );
  });
});

describe("on the paths of the Responses API", () => {
  /** The app behind the middlewares that refuse a request ahead of every route. */
  function createResponsesApp(path: string, handler: () => never) {
    const app = createApp();
    app.use("*", bodyLimit(100));
    app.use("*", shutdownGate());
    app.post(path, handler);
    return (body = "{}") =>
      app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": String(body.length) },
        body,
      });
  }

  it("answers OpenAI's error body, with the platform's code", async () => {
    const send = createResponsesApp("/api/responses", () => {
      throw conflict("previous_run_not_finished", "The run has not finished");
    });
    const res = await send();
    expect(res.status).toBe(409);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Request-Id")).toStartWith("req_");
    expect(await res.json()).toEqual({
      error: {
        message: "The run has not finished",
        type: "invalid_request_error",
        param: null,
        code: "previous_run_not_finished",
      },
    });
  });

  it("says each field that failed", async () => {
    const send = createResponsesApp("/api/responses", () => {
      throw validationFailed([
        { field: "input", code: "invalid_type", title: "Invalid", message: "Expected a text" },
        { field: "stream", code: "invalid_type", title: "Invalid", message: "Expected a boolean" },
      ]);
    });
    const { error } = (await (await send()).json()) as {
      error: { message: string; param: string };
    };
    expect(error.param).toBe("input");
    expect(error.message).toContain("input: Expected a text; stream: Expected a boolean");
  });

  it("covers the refusals raised ahead of the routes, and leaves the retry to those that pass", async () => {
    const send = createResponsesApp("/api/responses/run_1/cancel", () => {
      throw new Error("a secret");
    });
    const tooLarge = await send("x".repeat(200));
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get("x-should-retry")).toBe("false");
    expect(await tooLarge.json()).toMatchObject({ error: { type: "invalid_request_error" } });

    beginShutdownDrain();
    try {
      const stopping = await send();
      expect(stopping.status).toBe(503);
      expect(stopping.headers.get("x-should-retry")).toBeNull();
      expect(stopping.headers.get("Retry-After")).not.toBeNull();
      expect(await stopping.json()).toMatchObject({
        error: { type: "server_error", code: "shutting_down" },
      });
    } finally {
      _resetShutdownGateForTesting();
    }

    const failed = await send();
    expect(failed.status).toBe(500);
    expect(failed.headers.get("x-should-retry")).toBeNull();
    expect(await failed.text()).not.toContain("a secret");
  });

  it("has no client retry a create that failed inside: its run may have started", async () => {
    const send = createResponsesApp("/api/responses", () => {
      throw new Error("the read-back failed");
    });
    const res = await send();
    expect(res.status).toBe(500);
    expect(res.headers.get("x-should-retry")).toBe("false");
  });

  it("stops at those paths", async () => {
    const send = createResponsesApp("/api/responses-archive", () => {
      throw notFound("Nothing here");
    });
    const res = await send();
    expect(res.headers.get("Content-Type")).toBe("application/problem+json");
    expect(res.headers.get("x-should-retry")).toBeNull();
  });
});

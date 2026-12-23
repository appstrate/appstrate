// SPDX-License-Identifier: Apache-2.0

/**
 * Inbound authentication on the sidecar's control surface.
 *
 * The threat this closes: the per-run Docker network is NOT a boundary between
 * the sidecar and the runners. `integration-runtime-adapter-docker.ts` attaches
 * every third-party integration runner to `appstrate-exec-<runId>`, so without
 * this middleware a `source.kind: "local"` integration could `curl` the control
 * port and call a sibling integration's tools or read the workspace under the
 * run's identity. `--internal` blocks egress, not sibling-to-sibling traffic.
 *
 * Written against the real, UNWRAPPED `createApp`: the sibling suites go
 * through `helpers/authed-app.ts`, which stamps the header for them, so this is
 * the only file that can actually make the gate pass or fail.
 *
 * Every negative here sits next to the positive control that differs from it by
 * ONE thing — the header — so a route that started answering 401 for an
 * unrelated reason (missing config, bad Host, wrong body) cannot be mistaken
 * for the gate working.
 */

import { afterEach, describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { SIDECAR_AUTH_HEADER } from "@appstrate/core/sidecar-types";
import { createApp, sidecarAuthMiddleware, type AppDeps } from "../app.ts";
import { _setLogSinkForTesting } from "../logger.ts";
import { modernMcpInit } from "./helpers/mcp-rpc.ts";

const TOKEN = "s3cr3t-sidecar-token";
/** Same LENGTH as {@link TOKEN} — the comparison must not pass on length alone. */
const WRONG_TOKEN = "s3cr3t-sidecar-tokeX";

function makeDeps(overrides?: Partial<AppDeps>): AppDeps {
  return {
    config: {
      platformApiUrl: "http://mock:3000",
      runToken: "run-token-never-leaves-the-platform",
      sidecarAuthToken: TOKEN,
    },
    ...overrides,
  };
}

/**
 * One entry per control-port route, each with the request shape that SUCCEEDS
 * when the token is right. `Host` is present where the route also runs the
 * DNS-rebinding check, so the only variable left across the three cases is the
 * auth header.
 */
const PROTECTED_ROUTES = [
  {
    name: "GET /integrations",
    path: "/integrations?wait_ms=0",
    init: {} as RequestInit,
    okStatus: 200,
  },
  // No workspace in these deps: the handler's own answer is `409 no_workspace`.
  {
    name: "GET /workspace/file",
    path: "/workspace/file?path=a.txt",
    init: {} as RequestInit,
    okStatus: 409,
  },
  {
    name: "PUT /workspace/file",
    path: "/workspace/file?path=a.txt",
    init: { method: "PUT", body: "x" } as RequestInit,
    okStatus: 409,
  },
  {
    name: "GET /workspace/list",
    path: "/workspace/list?path=",
    init: {} as RequestInit,
    okStatus: 409,
  },
  {
    name: "POST /calls/flush",
    path: "/calls/flush",
    init: { method: "POST" } as RequestInit,
    okStatus: 204,
  },
  {
    name: "POST /mcp",
    path: "/mcp",
    init: modernMcpInit({ method: "tools/list" }, { Host: "sidecar" }),
    okStatus: 200,
  },
] as const;

/** Merge the auth header into a route's fixed init without mutating it. */
function withToken(init: RequestInit, token: string): RequestInit {
  const headers = new Headers(init.headers);
  headers.set(SIDECAR_AUTH_HEADER, token);
  return { ...init, headers };
}

describe("sidecar control surface — token authentication", () => {
  for (const route of PROTECTED_ROUTES) {
    describe(route.name, () => {
      it("refuses a request carrying no token", async () => {
        const app = createApp(makeDeps());
        const res = await app.request(route.path, route.init);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      });

      it("refuses a request carrying the wrong token", async () => {
        const app = createApp(makeDeps());
        const res = await app.request(route.path, withToken(route.init, WRONG_TOKEN));
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      });

      it("passes a request carrying the right token through to the handler", async () => {
        const app = createApp(makeDeps());
        const res = await app.request(route.path, withToken(route.init, TOKEN));
        // The positive control: same request, same deps, right token. Anything
        // other than 401 proves the middleware handed off — the handler's own
        // status is that route's business, asserted in its own suite.
        expect(res.status).not.toBe(401);
        expect(res.status).toBe(route.okStatus);
      });
    });
  }

  it("keeps /health open — it is the liveness probe the platform polls", async () => {
    const ready = await createApp(makeDeps()).request("/health");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ok" });
  });

  it("exempts /health exactly: a path that only starts with it needs the token", async () => {
    const app = createApp(makeDeps());
    for (const path of ["/healthz", "/health/x", "/health/", "/health/../mcp"]) {
      expect((await app.request(path)).status, path).toBe(401);
    }
  });

  it("refuses an Origin on /mcp before the token and the method are looked at", async () => {
    const app = createApp(makeDeps());
    for (const [method, token, otherwise] of [
      ["POST", WRONG_TOKEN, 401],
      ["GET", WRONG_TOKEN, 401],
      ["GET", TOKEN, 405],
    ] as const) {
      const from = (headers: Record<string, string>) =>
        app.request("/mcp", withToken({ method, headers: { Host: "sidecar", ...headers } }, token));
      const refused = await from({ Origin: "https://app.test" });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
      expect((await from({})).status).toBe(otherwise);
    }
  });

  it("denies by default: a sidecar with NO configured token authenticates nobody", async () => {
    // A sidecar that was never handed a token cannot tell the platform from the
    // integration runners on its network, so it must answer neither. The
    // control is the identical request against a CONFIGURED sidecar.
    const depsWithoutToken = makeDeps();
    delete depsWithoutToken.config.sidecarAuthToken;
    const app = createApp(depsWithoutToken);

    for (const route of PROTECTED_ROUTES) {
      // Even presenting the token the OTHER sidecar would accept.
      const res = await app.request(route.path, withToken(route.init, TOKEN));
      expect(res.status).toBe(401);
    }
    // Control: the same routes on a configured sidecar answer.
    const configured = createApp(makeDeps());
    for (const route of PROTECTED_ROUTES) {
      const res = await configured.request(route.path, withToken(route.init, TOKEN));
      expect(res.status).toBe(route.okStatus);
    }
    // …and /health stays up on the unconfigured one — an unauthenticatable
    // sidecar is still a process the platform has to be able to probe.
    expect((await app.request("/health")).status).toBe(200);
  });
});

describe("refusal log", () => {
  const previousLogLevel = process.env.LOG_LEVEL;
  afterEach(() => {
    _setLogSinkForTesting(null);
    if (previousLogLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previousLogLevel;
  });

  it("a runner hammering the surface writes one line per interval, carrying how many it held back", async () => {
    process.env.LOG_LEVEL = "warn";
    const lines: Record<string, unknown>[] = [];
    _setLogSinkForTesting((_level, line) => void lines.push(JSON.parse(line)));
    let now = 1_000_000;
    const app = new Hono();
    app.use("*", sidecarAuthMiddleware(TOKEN, { now: () => now }));
    app.get("/mcp", (c) => c.text("ok"));
    for (let i = 0; i < 500; i++) expect((await app.request("/mcp")).status).toBe(401);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ path: "/mcp", method: "GET" });
    expect(lines[0]).not.toHaveProperty("suppressed");
    now += 59_999;
    await app.request("/mcp");
    expect(lines).toHaveLength(1);
    now += 1;
    await app.request("/mcp");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ suppressed: 500 });
  });
});

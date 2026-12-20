// SPDX-License-Identifier: Apache-2.0

/**
 * HTTP surface of the `appstrate-runner` daemon: start a sandbox, list
 * them, stop one, reap the exited ones, and relay the platform to one
 * sandbox's sidecar control port.
 *
 * Two credentials cross the control relay, and they prove different things:
 *
 *   - the daemon token (`Authorization: Bearer`, checked here on every
 *     route) proves the caller is the platform this daemon serves. It
 *     stops at this daemon: the relay strips it before the guest hop.
 *   - the sidecar token (`x-appstrate-sidecar-auth`, minted per run by the
 *     platform) proves the caller holds that run's sidecar credential. The
 *     daemon neither checks, stores nor logs it: it rides the request to the
 *     sidecar in the guest, which checks it.
 *
 * Split from daemon.ts so tests can drive the full app via `app.request()`
 * (or a real `Bun.serve`) with a fake engine — no port, no KVM, no Linux.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import type { SandboxStartSpec } from "@appstrate/core/platform-types";
import { getErrorMessage } from "@appstrate/core/errors";
import { parseBearer } from "@appstrate/core/bearer";
import { logger } from "./logger.ts";
import {
  RUNNER_PROTOCOL_VERSION,
  RUNNER_ROUTES,
  SANDBOX_ID_RE,
  SandboxExistsError,
  sandboxControlPrefix,
  startSandboxBodySchema,
  stopSandboxBodySchema,
} from "./protocol.ts";
import { controlSubpath, relay, relayRefusal, type RelayFetch } from "./relay.ts";

/**
 * Cap of the JSON bodies (start, stop). The largest legitimate one is a
 * start spec (sidecar env + credential bundle) — kilobytes in practice.
 * The control relay streams and is not capped here: the sidecar bounds
 * what it reads.
 */
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/** What the daemon drives: the in-process engine (`../orchestrator.ts`). */
export interface SandboxEngine {
  startSandbox(spec: SandboxStartSpec): Promise<void>;
  stopSandbox(id: string): Promise<void>;
  /** The ids of every sandbox the engine holds, a start in flight included. */
  listSandboxes(): Promise<readonly string[]>;
  /** Tear down every sandbox whose microVM has already exited; returns how many. */
  reapExited(): Promise<number>;
  /**
   * The guest's `http://<ip>:<control port>` and the sandbox's signal
   * (aborted when it stops) for a booted sandbox, `null` for any other id.
   */
  controlUpstream(id: string): { origin: string; signal: AbortSignal } | null;
}

interface RunnerAppDeps {
  engine: SandboxEngine;
  /** Shared bearer secret — every request must present it. */
  token: string;
  /**
   * Guest→platform self-verification snapshot, computed once at boot
   * (see runner/net-probe.ts) and reported verbatim on /v1/health.
   */
  health?: {
    platformReachable: boolean;
    guestPathVerified: boolean | null;
  };
  /** Release of the installed guest artifacts; absent when locally built. */
  artifactsVersion?: string | null;
  /** The relay's upstream fetch. Tests inject one; production is the global `fetch`. */
  relayFetch?: RelayFetch;
}

/**
 * SHA-256 both sides before comparing: the digests always have the same
 * length, so neither the comparison loop nor a length check can leak how
 * many prefix characters of the real token an attacker got right.
 */
function tokenMatches(presented: string, expected: string): boolean {
  const a = new Bun.CryptoHasher("sha256").update(presented).digest();
  const b = new Bun.CryptoHasher("sha256").update(expected).digest();
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * Parse + validate a JSON body. Returns the typed data or a ready 400.
 *
 * Deliberately NOT `@appstrate/core/request-body`'s `readJsonBody`: this
 * standalone daemon answers plain `{ error }` bodies, not RFC-9457 errors.
 */
async function readBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, res: c.json({ error: "invalid JSON body" }, 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    // Paths and messages only — never the offending value, which may be a secret.
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    return { ok: false, res: c.json({ error: summary }, 400) };
  }
  return { ok: true, data: parsed.data };
}

const jsonBodyLimit = bodyLimit({
  maxSize: MAX_REQUEST_BODY_BYTES,
  onError: (c) => c.json({ error: "request body too large" }, 413),
});

/** Build the daemon's Hono app. Pure — no env reads, no side effects. */
export function createRunnerApp(deps: RunnerAppDeps): Hono {
  const { engine, token } = deps;
  const app = new Hono();

  // A failure is logged in full here and answered with a stable code: the
  // engine's messages name host paths and command lines, and a failed start
  // becomes the run's error, which its user reads.
  app.onError((err, c) => {
    logger.error("Runner route failed", { path: c.req.path, error: getErrorMessage(err) });
    return c.json(
      { error: "the runner failed; its log names the cause", code: "runner_failed" },
      500,
    );
  });

  app.use("*", async (c, next) => {
    const presented = parseBearer(c.req.header("authorization"));
    if (!presented || !tokenMatches(presented, token)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });

  app.get(RUNNER_ROUTES.health, (c) =>
    c.json({
      ok: true,
      adapter: "firecracker",
      protocol: RUNNER_PROTOCOL_VERSION,
      // The daemon binds its port only AFTER the engine's initialize()
      // succeeded (see daemon.ts) — a reachable daemon is an initialized one.
      initialized: true,
      platformReachable: deps.health?.platformReachable ?? false,
      guestPathVerified: deps.health?.guestPathVerified ?? null,
      artifactsVersion: deps.artifactsVersion ?? null,
    }),
  );

  app.post(RUNNER_ROUTES.startSandbox, jsonBodyLimit, async (c) => {
    const body = await readBody(c, startSandboxBodySchema);
    if (!body.ok) return body.res;
    try {
      await engine.startSandbox(body.data as SandboxStartSpec);
    } catch (err) {
      // A replayed or duplicated start must never allocate a second sandbox
      // for one id — nor be answered as if it owned the live one.
      if (err instanceof SandboxExistsError) {
        logger.warn("Duplicate sandbox start rejected", { sandboxId: body.data.id });
        return c.json({ error: getErrorMessage(err), code: "sandbox_exists" }, 409);
      }
      logger.error("Sandbox start failed", {
        sandboxId: body.data.id,
        error: getErrorMessage(err),
      });
      return c.json(
        {
          error: `the runner could not start sandbox ${body.data.id}; its log names the cause`,
          code: "sandbox_start_failed",
        },
        500,
      );
    }
    return c.body(null, 204);
  });

  app.get(RUNNER_ROUTES.listSandboxes, async (c) =>
    c.json({ sandboxes: await engine.listSandboxes() }),
  );

  app.post(RUNNER_ROUTES.stopSandbox, jsonBodyLimit, async (c) => {
    const body = await readBody(c, stopSandboxBodySchema);
    if (!body.ok) return body.res;
    await engine.stopSandbox(body.data.id);
    return c.body(null, 204);
  });

  app.post(RUNNER_ROUTES.reapSandboxes, async (c) =>
    c.json({ sandboxes: await engine.reapExited() }),
  );

  // The control relay: one sandbox, one port. The upstream origin is the
  // engine's record for this id (its guest IP, the fixed control port); the
  // request picks nothing but a checked path below it.
  app.all(RUNNER_ROUTES.sandboxControl, async (c) => {
    const refusal = relayRefusal(c.req.raw);
    if (refusal) return refusal;
    const id = c.req.param("id");
    if (!SANDBOX_ID_RE.test(id)) return c.json({ error: "invalid sandbox id" }, 400);
    const subpath = controlSubpath(new URL(c.req.url).pathname, sandboxControlPrefix(id));
    if (subpath === null) return c.json({ error: "path is not relayed" }, 400);
    const upstream = engine.controlUpstream(id);
    if (upstream === null) return c.json({ error: `no running sandbox ${id}` }, 404);
    const target = {
      origin: upstream.origin,
      pathPrefix: "",
      signal: upstream.signal,
      freshConnection: true,
    };
    return relay(c.req.raw, subpath, target, deps.relayFetch, (message) =>
      logger.warn("Sandbox control relay could not reach the guest", {
        sandboxId: id,
        error: message,
      }),
    );
  });

  // CONNECT never matches a route; answer it like any other unrelayed method.
  app.notFound((c) =>
    c.req.method === "CONNECT"
      ? c.json({ error: "method CONNECT is not relayed" }, 405)
      : c.json({ error: "not found" }, 404),
  );

  return app;
}

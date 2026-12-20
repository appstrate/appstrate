// SPDX-License-Identifier: Apache-2.0

/**
 * The result of a connect run (`runAt: "link"`).
 *
 * The bundle is sealed once ({@link sealConnectBundle}): AES-256-GCM under the per-connect-run key
 * the launcher handed the sidecar (`CONNECT_RESULT_KEY`), as base64(iv ‖ authTag ‖ ciphertext).
 * The launcher reads it from `GET /connect/result?wait_ms=` ({@link createConnectResultApp}) and
 * stops the sidecar when it has it.
 */

import { createCipheriv, randomBytes } from "node:crypto";
import { Hono } from "hono";
import type { CredentialBundle } from "@appstrate/connect/connect";
import type { SidecarConnectResult } from "@appstrate/core/sidecar-types";
import { controlHostMiddleware, parseWaitMs, sidecarAuthMiddleware } from "./app.ts";

/** Seal the captured bundle: plaintext credentials never leave the sidecar. */
export function sealConnectBundle(bundle: CredentialBundle, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(bundle), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

/**
 * `GET /health` (open) and `GET /connect/result?wait_ms=` behind the sidecar token, both behind
 * the control port's `Host` check. The result
 * route answers `{ sealed }` or `{ error }` once the connect run settled, and `204` when it has
 * not settled within `wait_ms` (poll again). `onResultRead` is called once, on the first answer
 * that carries the result; the route keeps answering it after that.
 */
export function createConnectResultApp(deps: {
  sidecarAuthToken: string;
  /** The connect run's id: the sidecar's container name a platform in a container reaches. */
  runId?: string;
  result: Promise<SidecarConnectResult>;
  onResultRead?: () => void;
}): Hono {
  let read = false;
  let settled: SidecarConnectResult | null = null;
  void deps.result.then((value) => {
    settled = value;
  });
  const app = new Hono();
  app.use("*", controlHostMiddleware(deps.runId));
  app.use("*", sidecarAuthMiddleware(deps.sidecarAuthToken));
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/connect/result", async (c) => {
    const waitMs = parseWaitMs(c.req.query("wait_ms"));
    if (waitMs === null) {
      return c.json({ error: "invalid_query", message: "wait_ms must be a whole number" }, 400);
    }
    if (settled === null && waitMs > 0) {
      const signal = c.req.raw.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        deps.result,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
      clearTimeout(timer);
      // `settled` is assigned in a `then` queued before this one resolved.
      await Promise.resolve();
    }
    if (settled === null) return c.body(null, 204);
    if (!read) {
      read = true;
      deps.onResultRead?.();
    }
    return c.json(settled);
  });
  return app;
}

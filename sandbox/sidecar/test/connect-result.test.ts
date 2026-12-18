// SPDX-License-Identifier: Apache-2.0

/**
 * The connect run's result over HTTP (`GET /connect/result?wait_ms=`): behind the sidecar token,
 * `204` until the run settles, then `{ sealed }` (AES-256-GCM, opened with the launcher's key) or
 * `{ error }`.
 */

import { describe, expect, it } from "bun:test";
import { createDecipheriv, randomBytes } from "node:crypto";
import {
  SIDECAR_AUTH_HEADER,
  sidecarConnectResultSchema,
  sidecarContainerName,
} from "@appstrate/core/sidecar-types";
import { createConnectResultApp, sealConnectBundle } from "../connect-result.ts";

const TOKEN = "connect-result-token";
const WRONG = "connect-result-tokeX";

function open(sealed: string, key: Buffer): unknown {
  const raw = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString(),
  );
}

const get = (app: ReturnType<typeof createConnectResultApp>, query: string, token?: string) =>
  app.request(`/connect/result${query}`, {
    headers: token === undefined ? {} : { [SIDECAR_AUTH_HEADER]: token },
  });

describe("GET /connect/result", () => {
  it("requires the sidecar token; /health stays open", async () => {
    const app = createConnectResultApp({
      sidecarAuthToken: TOKEN,
      result: Promise.resolve({ error: "x" }),
    });
    expect((await get(app, "")).status).toBe(401);
    expect((await get(app, "", WRONG)).status).toBe(401);
    expect((await get(app, "", TOKEN)).status).toBe(200);
    expect((await app.request("/health")).status).toBe(200);
  });

  it("answers only the sidecar's own Host, /health included", async () => {
    const runId = "connect_0123456789abcdef";
    const app = createConnectResultApp({
      sidecarAuthToken: TOKEN,
      runId,
      result: Promise.resolve({ error: "x" }),
    });
    const at = (path: string, host: string) =>
      app.request(path, { headers: { host, [SIDECAR_AUTH_HEADER]: TOKEN } });
    expect((await at("/health", "rebound.example")).status).toBe(403);
    expect((await at("/connect/result", "rebound.example:8080")).status).toBe(403);
    expect((await at("/connect/result", "127.0.0.1:8080")).status).toBe(200);
    expect((await at("/connect/result", sidecarContainerName(runId))).status).toBe(200);
  });

  it("answers 204 until the run settles, then the sealed bundle the launcher's key opens", async () => {
    const key = randomBytes(32);
    let settle!: (sealed: string) => void;
    const app = createConnectResultApp({
      sidecarAuthToken: TOKEN,
      result: new Promise<string>((resolve) => (settle = resolve)).then((sealed) => ({ sealed })),
    });
    expect((await get(app, "", TOKEN)).status).toBe(204);
    expect((await get(app, "?wait_ms=30", TOKEN)).status).toBe(204);

    const bundle = { auths: [{ auth_key: "primary", fields: { token: "t" } }] };
    const waiting = get(app, "?wait_ms=5000", TOKEN);
    settle(sealConnectBundle(bundle as never, key));
    const res = await waiting;
    expect(res.status).toBe(200);
    const body = sidecarConnectResultSchema.parse(await res.json());
    expect("sealed" in body && open(body.sealed, key)).toEqual(bundle);
    // The sealed text carries no plaintext credential.
    expect(JSON.stringify(body)).not.toContain('"token"');
  });

  it("answers the run's error", async () => {
    const app = createConnectResultApp({
      sidecarAuthToken: TOKEN,
      result: Promise.resolve({ error: "login refused" }),
    });
    expect(await (await get(app, "?wait_ms=10", TOKEN)).json()).toEqual({ error: "login refused" });
  });

  it("refuses a wait_ms that is not a whole number", async () => {
    const app = createConnectResultApp({ sidecarAuthToken: TOKEN, result: new Promise(() => {}) });
    expect((await get(app, "?wait_ms=abc", TOKEN)).status).toBe(400);
  });
});

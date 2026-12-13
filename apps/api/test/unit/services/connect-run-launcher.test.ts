// SPDX-License-Identifier: Apache-2.0

/**
 * The connect-run launcher (the production ConnectToolExecutor), driven against a fake sandbox
 * backend whose sidecar answers `GET /connect/result` (no Docker). Asserts:
 *   - the sandbox it starts carries the connect-mode spec (connectLoginSpec + integrations), a
 *     32-byte result key, the sidecar token, no workspace and a bounded lifetime;
 *   - it reads the sealed result once into a CredentialBundle, behind the sidecar token;
 *   - each failure is typed by AUDIENCE: a login-tool rejection becomes a caller-visible
 *     `ApiError` (400) carrying the tool's diagnostic, a timeout a 504, an instance with no
 *     sandbox backend `409 sandbox_backend_missing` — while every sidecar-internal fault stays a
 *     plain Error the routes collapse into an opaque 500;
 *   - it stops the sandbox by id in `finally`, even on error.
 */

import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { ApiError } from "../../../src/lib/errors.ts";
import type { SidecarConnectResult } from "@appstrate/core/sidecar-types";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { toCredentialStringMap } from "@appstrate/connect/integration-credentials";
import {
  _resetRunCapacityReadyForTesting,
  markRunCapacityReady,
} from "../../../src/services/orchestrator/agent-runtime-readiness.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";
import {
  createConnectRunExecutor,
  buildConnectLoginSpec,
  readConnectResult,
} from "../../../src/services/connect/connect-run-launcher.ts";
import {
  SandboxAnswerError,
  SandboxRedirectError,
  SIDECAR_CONNECT_RESULT_MAX_BYTES,
  SidecarTokenRejectedError,
} from "../../../src/services/run-loop/sandbox-session.ts";
import type { ConnectToolExecution } from "../../../src/services/connect/orchestrated-strategy.ts";
import {
  readConnectRunGrant,
  type ConnectRunGrant,
} from "../../../src/services/connect/connect-run-grant.ts";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
  connectToolBlock,
} from "../../helpers/integration-manifests.ts";
import { startFakeSandbox, type FakeSandboxOptions } from "../../helpers/fake-sandbox.ts";

beforeAll(() => {
  process.env.RUN_TOKEN_SECRET = process.env.RUN_TOKEN_SECRET ?? "connect-run-test-secret";
});

const MANIFEST: IntegrationManifest = localIntegrationManifest({
  name: "@scope/connect-it",
  server: { type: "python", entryPoint: "./server.py", env: { REGION: "ca-central" } },
  auths: {
    session: {
      type: "custom",
      authorizedUris: ["https://api.example.test/**"],
      connect: connectToolBlock({
        tool: "login",
        runAt: "link",
        produces: ["session_token"],
        reauthOn: [401],
      }),
      delivery: httpHeaderDelivery({
        name: "Authorization",
        prefix: "Bearer ",
        field: "session_token",
      }),
    },
  },
});

// The launcher names the published version the manifest was read from, carried on the execution.
const BUNDLE_VERSION = "1.4.2";

/**
 * The sidecar's result-channel sealing: AES-256-GCM, wire = base64(iv‖authTag‖ciphertext). Lets
 * the tests build the payload the launcher's `readConnectResult` opens.
 */
function sealConnectResult(bundle: unknown, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(bundle), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function execution(): ConnectToolExecution {
  return {
    scope: { orgId: "o", spaceId: "a" },
    actor: { type: "user", id: "u" },
    integrationId: "@scope/connect-it",
    authKey: "session",
    manifest: MANIFEST,
    bundleVersion: BUNDLE_VERSION,
    toolName: "login",
    produces: ["session_token"],
    inputs: { email: "a@b.c", password: "pw" },
    inputFields: ["email", "password"],
  };
}

describe("buildConnectLoginSpec", () => {
  it("derives the connectLogin block from the manifest auth + the integration's inline server", async () => {
    const spec = await buildConnectLoginSpec(execution());
    expect(spec.integrationId).toBe("@scope/connect-it");
    expect(spec.toolAllowlist).toEqual([]);
    // The runnable server config is the integration's own, INCLUDING the published version the
    // sidecar forwards when it fetches the integration's archive by `integrationId`.
    expect(spec.manifest.server).toEqual({
      type: "python",
      entry_point: "./server.py",
      version: BUNDLE_VERSION,
    });
    // The literal `mcp_config.env` of the server rides the spawn env, as on the agent-run path.
    expect(spec.spawnEnv).toEqual({ REGION: "ca-central" });
    // The version is looked up for the integration itself, in the run's org.
    expect(spec.connectLogin).toBeDefined();
    expect(spec.connectLogin!).toMatchObject({
      toolName: "login",
      produces: ["session_token"],
      authKey: "session",
      authType: "custom",
      authorizedUris: ["https://api.example.test/**"],
      inputs: { email: "a@b.c", password: "pw" },
      reauthOn: [401],
    });
    // AFPS delivery.http shape (snake_case header block).
    expect(spec.connectLogin!.deliveryHttp).toMatchObject({
      in: "header",
      name: "Authorization",
      prefix: "Bearer ",
      value: "{$credential.session_token}",
    });
    // Placeholder MITM auth so the sidecar wires the listener + source.
    expect(spec.httpDeliveryAuths?.session).toBeDefined();
    // The login runner's MITM enforces the auth's allowlist (#1458).
    expect(spec.egress).toEqual({
      authorizedUris: ["https://api.example.test/**"],
      declaredUris: ["https://api.example.test/**"],
      allowAllUris: false,
    });
  });

  it("hands the login tool non-string inputs by the rule the re-bootstrap reads them back with (#1897)", async () => {
    const ex = execution();
    ex.inputs = {
      email: "a@b.c",
      password: "pw",
      port: 5432,
      remember: false,
      hosts: ["a", "b"],
      opts: { tls: true },
      otp: null,
    };
    const spec = await buildConnectLoginSpec(ex);
    const expected = {
      email: "a@b.c",
      password: "pw",
      port: "5432",
      remember: "false",
      hosts: '["a","b"]',
      opts: '{"tls":true}',
    };
    expect(spec.connectLogin!.inputs).toEqual(expected);
    // The run-start re-bootstrap decrypts the persisted inputs through this same
    // function: both readers of one login input agree on it.
    expect(toCredentialStringMap(ex.inputs)).toEqual(expected);
  });

  it("carries allow_all_uris onto egress", async () => {
    const ex = execution();
    const allowAll = JSON.parse(JSON.stringify(MANIFEST)) as IntegrationManifest;
    const auth = allowAll.auths!.session as Record<string, unknown>;
    delete auth.authorized_uris;
    auth.allow_all_uris = true;
    ex.manifest = allowAll;
    const spec = await buildConnectLoginSpec(ex);
    expect(spec.egress).toEqual({ authorizedUris: [], declaredUris: [], allowAllUris: true });
  });

  it("throws when the auth has no delivery.http", async () => {
    const ex = execution();
    const noHttp = JSON.parse(JSON.stringify(MANIFEST)) as IntegrationManifest;
    delete (noHttp.auths!.session as { delivery?: unknown }).delivery;
    ex.manifest = noHttp;
    await expect(buildConnectLoginSpec(ex)).rejects.toThrow(/no delivery.http/);
  });

  it("throws when the integration is not a local source (no spawnable server)", async () => {
    const ex = execution();
    const remote = JSON.parse(JSON.stringify(MANIFEST)) as Record<string, unknown>;
    remote.source = {
      kind: "remote",
      remote: { url: "https://x/mcp", transport: "streamable-http" },
    };
    ex.manifest = remote as unknown as IntegrationManifest;
    await expect(buildConnectLoginSpec(ex)).rejects.toThrow(/no spawnable server/);
  });

  it("omits server.version when there is none to name (system integration, unpublished draft)", async () => {
    const spec = await buildConnectLoginSpec({ ...execution(), bundleVersion: null });
    expect(spec.manifest.server).toEqual({
      type: "python",
      entry_point: "./server.py",
    });
  });
});

/** Run `fn` and return whatever it threw (never a value) — lets a test inspect
 *  the error's TYPE and status, which `expect().toThrow()` cannot. */
function catchErr(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to throw");
}

const rejectedWith = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );

describe("readConnectResult", () => {
  const KEY = randomBytes(32);
  const failed = (error: string): SidecarConnectResult => ({ error });

  it("opens the sealed result into a CredentialBundle", () => {
    const bundle = { outputs: { session_token: "sess-1" }, expiresAt: null };
    const out = readConnectResult({ sealed: sealConnectResult(bundle, KEY) }, KEY);
    expect(out.outputs.session_token).toBe("sess-1");
  });

  it("throws on an error result", () => {
    expect(() => readConnectResult(failed("login tool 500"), KEY)).toThrow(
      /connect-run failed: login tool 500/,
    );
  });

  // ─── failure legibility ───
  // The error is a catch-all: the sidecar puts the message of ANY throw in connect mode on it.
  // Only the subset the LOGIN TOOL itself authored is caller-safe, so only that subset becomes a
  // 4xx the routes pass through; everything else stays a plain Error → generic 500.

  it("surfaces a login-tool rejection as a 400 ApiError carrying the tool's diagnostic", () => {
    const err = catchErr(() =>
      readConnectResult(
        failed("connect-login: login tool reported an error: Invalid password for user a@b.c"),
        KEY,
      ),
    );
    expect(err).toBeInstanceOf(ApiError);
    const api = err as ApiError;
    expect(api.status).toBe(400);
    expect(api.code).toBe("login_rejected");
    expect(api.param).toBe("credentials");
    // Cause…
    expect(api.message).toContain("Invalid password for user a@b.c");
    // …and remedy.
    expect(api.message).toContain("Check the credentials you submitted");
    // The tool's own words, for a client to show beside its own sentence.
    expect(api.extensions).toEqual({
      login_refusal: "integration",
      integration_diagnostic: "Invalid password for user a@b.c.",
    });
  });

  it("falls back to a neutral diagnostic when the login tool reported no text", () => {
    const err = catchErr(() =>
      readConnectResult(failed("connect-login: login tool reported an error"), KEY),
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).message).toContain("rejected the submitted credentials");
    expect((err as ApiError).extensions).toBeUndefined();
  });

  it("clips a runaway integration-authored diagnostic", () => {
    const err = catchErr(() =>
      readConnectResult(
        failed(`connect-login: login tool reported an error: ${"x".repeat(5000)}`),
        KEY,
      ),
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message.length).toBeLessThan(500);
    expect((err as ApiError).message).toContain("…");
  });

  it("keeps a sidecar-internal error a plain Error (generic 500, nothing leaked)", () => {
    // Spawn / MITM / CA faults land on the SAME channel and their text can carry host paths and
    // namespaces — they must not become a caller-visible 4xx.
    for (const internal of [
      "runConnectOnce: spec has no manifest.server to spawn",
      "connect-login: no upstream client registered for namespace 'connect-it'",
      "connect-run: CONNECT_RESULT_KEY missing — refusing to emit bundle",
    ]) {
      const err = catchErr(() => readConnectResult(failed(internal), KEY));
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ApiError);
    }
  });

  it("throws when the sealed result cannot be opened (wrong key)", () => {
    const sealed = sealConnectResult({ outputs: { session_token: "sess-1" } }, KEY);
    expect(() => readConnectResult({ sealed }, randomBytes(32))).toThrow(/could not be decrypted/);
  });

  it("throws on invalid sealing framing, as a plain Error", () => {
    const err = catchErr(() => readConnectResult({ sealed: "not-base64-payload" }, KEY));
    expect(err).not.toBeInstanceOf(ApiError);
    expect((err as Error).message).toMatch(/could not be decrypted/);
  });

  it("throws on a sealed payload wrapping invalid JSON", () => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", KEY, iv);
    const ct = Buffer.concat([cipher.update("{not json}", "utf8"), cipher.final()]);
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
    expect(() => readConnectResult({ sealed }, KEY)).toThrow(/invalid JSON/);
  });
});

describe("createConnectRunExecutor.run", () => {
  const BUNDLE = { outputs: { session_token: "sess-1" }, expiresAt: null };
  const sealed = (key: Buffer): SidecarConnectResult => ({
    sealed: sealConnectResult(BUNDLE, key),
  });

  let fake: ReturnType<typeof startFakeSandbox> | undefined;
  /** A fake backend; the grant as the store holds it when the sandbox starts. */
  function sandbox(opts: FakeSandboxOptions = {}) {
    const grants: Array<Promise<ConnectRunGrant | null>> = [];
    fake = startFakeSandbox({
      onStart: (spec) => grants.push(readConnectRunGrant(spec.id)),
      ...opts,
    });
    return { fake, grants };
  }
  afterEach(() => {
    fake?.close();
    fake = undefined;
    _setSandboxBackendForTesting(undefined);
  });

  it("starts a connect-mode sandbox, reads its result once and stops it", async () => {
    const { fake } = sandbox({ connectResult: sealed });
    const result = await createConnectRunExecutor({ backend: fake.backend }).run(execution());

    expect(result.outputs.session_token).toBe("sess-1");
    expect(fake.starts).toHaveLength(1);
    const start = fake.starts[0]!;
    expect(start.id.startsWith("connect_")).toBe(true);
    expect(start.workspace).toBe(false);
    expect(start.resources).toBeNull();
    // The login's own bound (60 s by default) and a margin, never the backend's default.
    expect(start.maxLifetimeSeconds).toBe(120);
    // The connect-mode spec on both fields, a 32-byte result key, a token of its own.
    expect(Buffer.from(start.sidecar.connectResultKey!, "base64").length).toBe(32);
    expect(start.sidecar.connectLoginSpec!.connectLogin!.toolName).toBe("login");
    expect(start.sidecar.integrations).toHaveLength(1);
    expect(start.sidecar.runToken).toContain(".");
    expect(start.sidecar.sidecarAuthToken!.length).toBeGreaterThanOrEqual(43);
    // The result was asked for once, behind the token; the sandbox was stopped by its id.
    const reads = fake.requests.filter((r) => r.path === "/connect/result");
    expect(reads).toEqual([{ method: "GET", path: "/connect/result", token: "valid" }]);
    expect(fake.stops).toEqual([start.id]);
  });

  it("keeps polling while the result is pending", async () => {
    let asked = 0;
    const { fake } = sandbox({ connectResult: (key) => (++asked < 3 ? null : sealed(key)) });
    const result = await createConnectRunExecutor({ backend: fake.backend }).run(execution());
    expect(result.outputs.session_token).toBe("sess-1");
    expect(asked).toBe(3);
  });

  // ─── authorization grant lifecycle ───
  // A connect run has no `runs` row and no agent, so nothing the run-token pipeline reads can
  // authorise its sidecar. The grant IS its authorization: it exists before the sandbox starts,
  // names only what the spec resolved, and is gone the moment the run ends — on every exit path.

  it("publishes the grant BEFORE the sandbox starts, naming exactly the resolved integration + version", async () => {
    const { fake, grants } = sandbox({ connectResult: sealed });
    await createConnectRunExecutor({ backend: fake.backend }).run(execution());

    expect(grants).toHaveLength(1);
    expect(await grants[0]).toEqual({
      orgId: "o",
      integrationId: "@scope/connect-it",
      version: BUNDLE_VERSION,
    });
    // Revoked on the success path.
    expect(await readConnectRunGrant(fake.starts[0]!.id)).toBeNull();
  });

  it("revokes the grant and stops the sandbox when the connect run FAILS", async () => {
    const { fake, grants } = sandbox({
      connectResult: () => ({ error: "upstream rejected the secret" }),
    });
    await expect(
      createConnectRunExecutor({ backend: fake.backend }).run(execution()),
    ).rejects.toThrow(/upstream rejected the secret/);
    // Positive control: the grant WAS live while the sandbox ran.
    expect(await grants[0]).not.toBeNull();
    expect(await readConnectRunGrant(fake.starts[0]!.id)).toBeNull();
    expect(fake.stops).toEqual([fake.starts[0]!.id]);
  });

  it("answers a 504 on timeout, revoking the grant and stopping the sandbox", async () => {
    const { fake, grants } = sandbox({ connectResult: () => null });
    const err = (await rejectedWith(
      createConnectRunExecutor({ backend: fake.backend, timeoutMs: 150 }).run(execution()),
    )) as ApiError;
    // Not a server bug: retrying is the right move.
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(504);
    expect(err.code).toBe("timeout");
    expect(err.message).toMatch(/timed out after 150ms/);
    expect(await grants[0]).not.toBeNull();
    expect(await readConnectRunGrant(fake.starts[0]!.id)).toBeNull();
    expect(fake.stops).toEqual([fake.starts[0]!.id]);
  });

  // A control URL lives only as long as the sandbox and the process that started it: a sidecar
  // that answered once and then stops answering (its sandbox died, its forwarder went with a
  // restarting platform) ends the login at once, rather than being polled until the timeout.
  it("ends the login at once when its sidecar stops answering, stopping the sandbox", async () => {
    const { fake, grants } = sandbox({
      connectResult: () => {
        setTimeout(() => fake!.close(), 20);
        return null;
      },
    });
    const started = Date.now();
    await expect(
      createConnectRunExecutor({ backend: fake.backend, timeoutMs: 10_000 }).run(execution()),
    ).rejects.toThrow(/stopped answering/);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await grants[0]).not.toBeNull();
    expect(await readConnectRunGrant(fake.starts[0]!.id)).toBeNull();
    expect(fake.stops).toEqual([fake.starts[0]!.id]);
  });

  it("ends the login on a redirected result read, without following it", async () => {
    const hits: string[] = [];
    const target = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        hits.push(new URL(req.url).pathname);
        return Response.json({ sealed: "from-the-target" });
      },
    });
    try {
      const { fake } = sandbox({
        connectResult: sealed,
        intercept: (_req, url) =>
          url.pathname === "/connect/result"
            ? new Response(null, {
                status: 307,
                headers: { location: `http://127.0.0.1:${target.port}/latest/meta-data` },
              })
            : undefined,
      });
      const err = await rejectedWith(
        createConnectRunExecutor({ backend: fake.backend, timeoutMs: 10_000 }).run(execution()),
      );
      expect(err).toBeInstanceOf(SandboxRedirectError);
      expect(String(err)).toContain("answered a redirect (307)");
      expect(hits).toEqual([]);
      expect(fake.stops).toEqual([fake.starts[0]!.id]);
    } finally {
      target.stop(true);
    }
  });

  it("answers a 504 when its sandbox does not start within the login's deadline, and stops it once started", async () => {
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const { fake } = sandbox({ connectResult: sealed, holdStart: release });
    const err = (await rejectedWith(
      createConnectRunExecutor({ backend: fake.backend, timeoutMs: 150 }).run(execution()),
    )) as ApiError;
    expect(err.status).toBe(504);
    expect(err.message).toMatch(/timed out after 150ms/);
    expect(await readConnectRunGrant(fake.starts[0]!.id)).toBeNull();

    // The finally's stop found nothing yet; a second one follows once the start settles.
    expect(fake.stops).toEqual([fake.starts[0]!.id]);
    resolve();
    for (let i = 0; i < 50 && fake.stops.length < 2; i++) await Bun.sleep(10);
    expect(fake.stops).toEqual([fake.starts[0]!.id, fake.starts[0]!.id]);
    expect(fake.running()).toBe(false);
  });

  for (const [what, answer, why] of [
    [
      "over its bound",
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (c) => c.enqueue(new Uint8Array(1 << 16).fill(0x20)),
          }),
        ),
      `over ${SIDECAR_CONNECT_RESULT_MAX_BYTES} bytes`,
    ],
    ["outside the contract", () => Response.json({ sealed: 7 }), "outside the sidecar's contract"],
  ] as const) {
    it(`fails the login on a result ${what}, stopping the sandbox`, async () => {
      const { fake } = sandbox({
        intercept: (_req, url) => (url.pathname === "/connect/result" ? answer() : undefined),
      });
      const err = await rejectedWith(
        createConnectRunExecutor({ backend: fake.backend, timeoutMs: 10_000 }).run(execution()),
      );
      expect(err).toBeInstanceOf(SandboxAnswerError);
      expect(String(err)).toContain(why);
      expect(fake.stops).toEqual([fake.starts[0]!.id]);
    });
  }

  it("stops the sandbox a start that failed half-way left", async () => {
    // Handled here: the fake awaits it only once the start is called.
    const failedStart = Promise.reject(new Error("network create failed"));
    failedStart.catch(() => {});
    const { fake } = sandbox({ holdStart: failedStart });
    await expect(
      createConnectRunExecutor({ backend: fake.backend }).run(execution()),
    ).rejects.toThrow(/network create failed/);
    expect(fake.stops).toEqual([fake.starts[0]!.id]);
    expect(await readConnectRunGrant(fake.starts[0]!.id)).toBeNull();
  });

  it("names a refused sidecar token without echoing it", async () => {
    const { fake } = sandbox({ connectResult: sealed });
    // The sidecar holds another token than the one the launcher minted.
    const backend = {
      ...fake.backend,
      startSandbox: (spec: Parameters<typeof fake.backend.startSandbox>[0]) =>
        fake.backend.startSandbox({
          ...spec,
          sidecar: { ...spec.sidecar, sidecarAuthToken: "another-token" },
        }),
    };
    const err = (await rejectedWith(
      createConnectRunExecutor({ backend }).run(execution()),
    )) as Error;
    expect(err).toBeInstanceOf(SidecarTokenRejectedError);
    expect(err.message).not.toContain("another-token");
    expect(fake.stops).toHaveLength(1);
  });

  it("refuses with 409 sandbox_backend_missing on an instance with no sandbox backend", async () => {
    _setSandboxBackendForTesting(null);
    const err = (await rejectedWith(createConnectRunExecutor().run(execution()))) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("sandbox_backend_missing");
  });

  it("starts the instance's sandbox backend when none is injected", async () => {
    const { fake } = sandbox({ connectResult: sealed });
    _setSandboxBackendForTesting(fake.backend);
    await createConnectRunExecutor().run(execution());
    expect(fake.starts).toHaveLength(1);
    expect(fake.stops).toHaveLength(1);
  });
});

describe("createConnectRunExecutor.run — run capacity", () => {
  // The preload marks the flag ready for the whole process: restore it.
  afterEach(() => markRunCapacityReady());

  it("refuses with 503 run_capacity_starting before starting any sandbox", async () => {
    const fake = startFakeSandbox({});
    const executor = createConnectRunExecutor({ backend: fake.backend });
    _resetRunCapacityReadyForTesting();

    const err = (await rejectedWith(executor.run(execution()))) as ApiError;

    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(503);
    expect(err.code).toBe("run_capacity_starting");
    expect(fake.starts).toEqual([]);
  });
});

// SPDX-License-Identifier: Apache-2.0

/**
 * P4 — the production {@link ConnectToolExecutor} binding: the ephemeral
 * connect-run substrate for `runAt: "link"` connect.tool auths.
 *
 * At dashboard "Connect" (and on out-of-run re-bootstrap), the
 * {@link OrchestratedStrategy} hands one {@link ConnectToolExecution} to this
 * executor's `run(...)`. The executor:
 *
 *   1. mints a connect-run id + run-token,
 *   2. builds a single {@link IntegrationSpawnSpec} carrying a `connectLogin`
 *      block derived from the execution's manifest auth,
 *   3. starts a sandbox through the instance's sandbox backend, its sidecar in
 *      connect mode (`connectLoginSpec` set) under a sidecar token minted for
 *      this login,
 *   4. reads the result ONCE from the sidecar's `GET /connect/result` and
 *      decrypts it into a {@link CredentialBundle} (or a thrown error),
 *   5. stops the sandbox by id in a `finally` — even on error / timeout.
 *
 * The captured bundle is returned to the OrchestratedStrategy, which persists
 * it (incl. the login secret when `persistLoginSecret`).
 *
 * Security: the login secret travels in `connectLogin.inputs` inside
 * `CONNECT_LOGIN_JSON` (same trust level as `spawnEnv`) and is substituted
 * proxy-side by the sidecar's MITM — never handed to tool code, never logged.
 * The sidecar seals the captured bundle with a per-connect-run ephemeral
 * AES-256-GCM key this launcher generates and hands it via `CONNECT_RESULT_KEY`
 * (same env trust channel as `CONNECT_LOGIN_JSON`), and serves it only behind
 * the sidecar token. The launcher retains key and token in memory and decrypts
 * the result below.
 */

import { getAppstrateConnectMeta } from "@appstrate/core/integration";
import { createDecipheriv, randomBytes } from "node:crypto";

import { toCredentialStringMap } from "@appstrate/connect/integration-credentials";
import { ApiError } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { bounded } from "../../lib/bounded.ts";
import { signRunToken } from "../../lib/run-token.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import {
  CONNECT_LOGIN_TOOL_ERROR_PREFIX,
  SIDECAR_AUTH_HEADER,
  SIDECAR_LONG_POLL_MAX_MS,
  sidecarConnectResultSchema,
  type IntegrationSpawnSpec,
  type SidecarConnectResult,
} from "@appstrate/core/sidecar-types";
import type { SandboxBackend } from "@appstrate/core/platform-types";
import {
  getIntegrationSourceKind,
  getLocalServer,
  getLocalServerEnv,
} from "@appstrate/core/integration";
import { effectiveMcpServerType } from "@appstrate/core/mcp-server";
import { runnerEgressFor, type AfpsManifestAuth } from "../integration-manifest-helpers.ts";
import {
  getSandboxBackend,
  SANDBOX_BACKEND_MISSING_DETAIL,
} from "../orchestrator/sandbox-backends.ts";
import { assertRunCapacityReady } from "../orchestrator/agent-runtime-readiness.ts";
import {
  fetchSidecar,
  mintSidecarAuthToken,
  readSidecarAnswer,
  SIDECAR_CONNECT_RESULT_MAX_BYTES,
  SandboxRedirectError,
  SandboxStoppedError,
  SidecarTokenRejectedError,
  stopSandboxBounded,
} from "../run-loop/sandbox-session.ts";
import {
  CONNECT_ID_PREFIX,
  connectRunGrantTtlSeconds,
  deleteConnectRunGrant,
  writeConnectRunGrant,
} from "./connect-run-grant.ts";
import type { ConnectToolExecution, ConnectToolExecutor } from "./orchestrated-strategy.ts";
import { loginRejected, loginTimedOut, type CredentialBundle } from "./strategy.ts";

/** Cap on the integration-authored diagnostic we echo back to the caller. */
const MAX_DIAGNOSTIC_CHARS = 300;

/**
 * Extract the caller-safe login diagnostic from the `error` of a connect result,
 * or `null` when the message is a sidecar-internal fault (which the caller must
 * never see). Returns the tool's own text as a sentence, or `""`
 * when it carried none.
 *
 * The discriminator is `CONNECT_LOGIN_TOOL_ERROR_PREFIX`, which the sidecar's
 * connect-login primitive puts on a failure the LOGIN TOOL ITSELF reported — the
 * ONE error class on this channel written for the person logging in ("wrong
 * password", "MFA required", "captcha").
 *
 * The `error` is a catch-all — `sandbox/sidecar/server.ts` puts the scrubbed
 * `err.message` of ANY throw in connect mode on it, including runner-spawn
 * failures, CA/MITM faults and bundle-framing errors whose text can carry host
 * paths, namespaces and env-var names. Those must NOT reach the caller of the
 * hosted end-user form, so only the marked subset is surfaced here; everything
 * else stays an opaque 500 with the raw text in the platform logs.
 */
function loginToolDiagnostic(msg: string): string | null {
  if (!msg.startsWith(CONNECT_LOGIN_TOOL_ERROR_PREFIX)) return null;
  const detail = msg.slice(CONNECT_LOGIN_TOOL_ERROR_PREFIX.length).replace(/^:\s*/, "").trim();
  if (!detail) return "";
  // The text is authored by the integration package — clip it so a runaway
  // upstream body can't be pasted wholesale into an API response.
  const clipped =
    detail.length > MAX_DIAGNOSTIC_CHARS ? `${detail.slice(0, MAX_DIAGNOSTIC_CHARS)}…` : detail;
  return /[.!?…]$/.test(clipped) ? clipped : `${clipped}.`;
}

/** How long to wait for the connect-run sidecar to mint the session before stopping it. */
const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;

/** Margin past the login's own timeout after which the backend kills a sandbox the platform lost. */
const CONNECT_LIFETIME_MARGIN_SECONDS = 60;

/** Pause before asking again a sidecar that does not answer yet (still starting). */
const CONNECT_RESULT_RETRY_MS = 250;

interface ConnectRunExecutorOptions {
  /** Injectable sandbox backend — production reads the instance's ({@link getSandboxBackend}). */
  backend?: SandboxBackend;
  /** Override the connect-run timeout (ms). Defaults to 60s. */
  timeoutMs?: number;
}

/**
 * Build the single {@link IntegrationSpawnSpec} the connect-run sidecar boots.
 * Derives the spawn spec's TS-internal `authType` / `authorizedUris` /
 * `deliveryHttp` fields from the execution's manifest auth — the same fields
 * the spawn resolver emits for the run-start path. These names are
 * TS-internal (camelCase per the documented Zone 3 carve-out); the
 * snake_case-on-wire mapping (`authorized_uris`, `delivery.http`) happens at
 * serialization. Throws (mapped onto a structured strategy error) when the
 * manifest auth is mis-declared (missing auth or `delivery.http`).
 */
export async function buildConnectLoginSpec(
  execution: ConnectToolExecution,
): Promise<IntegrationSpawnSpec> {
  const auths = (execution.manifest.auths ?? {}) as Record<string, AfpsManifestAuth>;
  const auth = auths[execution.authKey];
  if (!auth) {
    throw new Error(
      `connect-run: auth '${execution.authKey}' not declared on '${execution.integrationId}'`,
    );
  }
  const deliveryHttp = auth.delivery?.http;
  if (!deliveryHttp) {
    throw new Error(
      `connect-run: auth '${execution.authKey}' has no delivery.http — nothing to inject the captured session into`,
    );
  }

  // connect.tool requires a LOCAL runner — `remote`/`api` sources have no spawnable server. A
  // local source declares its server inline and ships its payload in the integration's own
  // archive.
  const sourceKind = getIntegrationSourceKind(execution.manifest);
  if (sourceKind !== "local") {
    throw new Error(
      `connect-run: integration '${execution.integrationId}' has no spawnable server (connect.tool requires a local node|python|binary|uv runner)`,
    );
  }
  // The runtime this server actually spawns under — the SAME core reader the agent-run spawn
  // resolver uses, so both paths spawn a given integration under one interpreter.
  const localServer = getLocalServer(execution.manifest);
  const type = localServer ? effectiveMcpServerType(execution.manifest) : undefined;
  if (!localServer || !type) {
    throw new Error(
      `connect-run: integration '${execution.integrationId}' local source has no runnable source.server`,
    );
  }
  const version = execution.bundleVersion;

  const connectMeta = getAppstrateConnectMeta(auth.connect);
  const reauthOn = connectMeta?.reauth_on;
  const authorizedUris = auth.authorized_uris ?? [];
  const egress = runnerEgressFor(auth, authorizedUris);

  return {
    integrationId: execution.integrationId,
    // Use the package ID as the namespace input, as the agent-run spawn resolver does.
    namespace: execution.integrationId,
    // connect-run only spawns local servers (the connect-login
    // tool can't run against a remote managed MCP — `runConnectOnce`
    // hard-rejects `sourceKind === "remote"`).
    sourceKind: "local",
    manifest: {
      name: execution.manifest.name,
      version: execution.manifest.version,
      // The runnable bytes live in the integration's own archive, fetched by `integrationId`.
      server: {
        type,
        entry_point: localServer.entry_point,
        // The published version the manifest was read from, served by the byte route as
        // `?version=`. Absent for a system integration and for an unpublished draft.
        ...(version ? { version } : {}),
      },
    },
    // The server's literal `mcp_config.env`, as on the agent-run path.
    spawnEnv: getLocalServerEnv(execution.manifest),
    // Placeholder MITM auth so the sidecar creates the per-integration source +
    // listener. The real session is captured by runConnectLogin at boot.
    httpDeliveryAuths: {
      [execution.authKey]: {
        authType: auth.type,
        headerName: "",
        headerPrefix: "",
        value: "",
        allowServerOverride: false,
        authorizedUris: [...authorizedUris],
        expiresAtEpochMs: null,
      },
    },
    // No agent — expose nothing.
    toolAllowlist: [],
    connectLogin: {
      toolName: execution.toolName,
      ...(execution.produces ? { produces: execution.produces } : {}),
      authKey: execution.authKey,
      authType: auth.type,
      authorizedUris: [...authorizedUris],
      deliveryHttp,
      variables: {},
      // Same projection as the run-start re-bootstrap reads back from storage
      // (`decryptCredentialInputsToStringMap`), so a login input is never
      // delivered on the first login and lost on the next.
      inputs: toCredentialStringMap(execution.inputs),
      ...(reauthOn ? { reauthOn: [...reauthOn] } : {}),
    },
    // The login runner's MITM enforces the same allowlist as an agent run's.
    ...(egress ? { egress } : {}),
  };
}

/**
 * Decrypt a connect-run result payload. The wire format written by the sidecar
 * (`sandbox/sidecar/server.ts`) is base64(iv‖authTag‖ciphertext) under
 * AES-256-GCM keyed by the per-connect-run ephemeral `resultKey`. Any failure
 * (malformed base64, truncated payload, auth-tag mismatch, wrong key) throws —
 * the caller maps it onto a structured "could not decrypt" strategy error.
 */
function decryptConnectResult(payloadB64: string, resultKey: Buffer): string {
  const buf = Buffer.from(payloadB64, "base64");
  // 12-byte GCM iv + 16-byte auth tag = 28-byte minimum framing.
  if (buf.length < 28) {
    throw new Error("connect-run: result payload too short to contain iv + auth tag");
  }
  const iv = buf.subarray(0, 12);
  const authTag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", resultKey, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/**
 * Read a connect run's result: the {@link CredentialBundle} of `{ sealed }`
 * (decrypted with `resultKey`), or the throw of `{ error }`.
 *
 * The throw is typed by audience, not by convenience:
 *   - a login-tool rejection (see {@link loginToolDiagnostic}) throws an
 *     `ApiError` 400 carrying the tool's diagnostic — the routes' existing
 *     `if (err instanceof ApiError) throw err` passthrough hands it to the
 *     caller verbatim;
 *   - every other failure (bad bundle framing, decrypt failure, malformed
 *     payload, sidecar-internal fault) throws a PLAIN Error, which the routes
 *     log and collapse into the generic 500 — sidecar internals must never
 *     reach an end user on the hosted connect form.
 */
export function readConnectResult(
  result: SidecarConnectResult,
  resultKey: Buffer,
): CredentialBundle {
  if ("error" in result) {
    const msg = result.error.trim();
    const diagnostic = loginToolDiagnostic(msg);
    if (diagnostic !== null) {
      // The login tool rejected the caller's OWN credentials — a 4xx about
      // their input, not a server fault. Surface the tool's diagnostic so the
      // connect form can say "wrong password" / "MFA required" instead of
      // "An internal error occurred", and name the remedy.
      // The tool's own text, if any, rides `integration_diagnostic` for a client to show as is.
      throw diagnostic
        ? loginRejected(diagnostic, { kind: "integration", diagnostic })
        : loginRejected("The integration rejected the submitted credentials.");
    }
    // Anything else is a sidecar-internal fault: stay a plain Error so the
    // routes map it to a generic 500 (the raw text is logged there) rather than
    // exposing sidecar internals to a hosted-form caller.
    throw new Error(`connect-run failed: ${msg || "unknown error"}`);
  }
  let json: string;
  try {
    json = decryptConnectResult(result.sealed, resultKey);
  } catch {
    // Never surface the raw payload / crypto detail — a decrypt failure is
    // opaque by design (wrong key, tampered or truncated payload).
    throw new Error("connect-run: result could not be decrypted");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("connect-run: result carried invalid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("connect-run: result is not a JSON object");
  }
  const bundle = parsed as CredentialBundle;
  if (typeof bundle.outputs !== "object" || bundle.outputs === null) {
    throw new Error("connect-run: result bundle missing `outputs`");
  }
  return bundle;
}

/**
 * Wait for the connect sidecar's result at `controlUrl`, until `deadline` (the login's
 * `timeoutMs` from its start): long-polls `GET /connect/result`, retrying while the sidecar does
 * not answer yet. Once it has answered, a sidecar that stops answering ends the login at once
 * ({@link SandboxStoppedError}): nothing restarts it; a redirect ends it too
 * ({@link SandboxRedirectError}), never followed. The result is read once and kept: the
 * sidecar exits shortly after the first read.
 */
async function awaitConnectResult(
  controlUrl: string,
  sidecarAuthToken: string,
  connectId: string,
  deadline: number,
  timeoutMs: number,
): Promise<SidecarConnectResult> {
  let last: unknown;
  let answered = false;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      logger.warn("connect-run timed out", {
        connectId,
        timeoutMs,
        ...(last === undefined ? {} : { lastError: getErrorMessage(last) }),
      });
      // Not a server bug: the login dance did not finish inside the budget
      // (slow provider, an interactive step the tool cannot complete). A
      // gateway-timeout tells the caller retrying is the right move.
      throw loginTimedOut(timeoutMs);
    }
    const waitMs = Math.min(remaining, SIDECAR_LONG_POLL_MAX_MS);
    let res: Response;
    try {
      res = await fetchSidecar(connectId, `${controlUrl}/connect/result?wait_ms=${waitMs}`, {
        headers: { [SIDECAR_AUTH_HEADER]: sidecarAuthToken },
        signal: AbortSignal.timeout(remaining + 5_000),
      });
    } catch (err) {
      if (err instanceof SandboxRedirectError) throw err;
      if (answered) throw new SandboxStoppedError(connectId, err);
      // The sidecar is still starting (connection refused): ask again.
      last = err;
      await Bun.sleep(Math.min(CONNECT_RESULT_RETRY_MS, Math.max(0, deadline - Date.now())));
      continue;
    }
    answered = true;
    if (res.status === 401) {
      await res.body?.cancel();
      throw new SidecarTokenRejectedError(connectId);
    }
    if (res.status === 204) {
      await res.body?.cancel();
      continue;
    }
    if (res.ok) {
      // Read within its bound and checked; a refused answer is operator-facing, as below.
      return readSidecarAnswer(
        connectId,
        res,
        sidecarConnectResultSchema,
        "its connect result",
        SIDECAR_CONNECT_RESULT_MAX_BYTES,
      );
    }
    await res.body?.cancel();
    // Operator-facing only: the routes log it and answer a generic 500.
    throw new Error(`connect-run: the sidecar answered its result with status ${res.status}`);
  }
}

class ConnectRunExecutor implements ConnectToolExecutor {
  private readonly backend: SandboxBackend | undefined;
  private readonly timeoutMs: number;

  constructor(opts: ConnectRunExecutorOptions = {}) {
    this.backend = opts.backend;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  async run(execution: ConnectToolExecution): Promise<CredentialBundle> {
    // A connect login starts a sandbox: refused until the boot's run-capacity
    // phase is done (see `assertRunCapacityReady`), and on an instance with no
    // sandbox backend. An injected backend (tests) is the caller's contract.
    assertRunCapacityReady();
    if (!this.backend && getSandboxBackend() === null) {
      // The public `detail` is deliberately generic: `POST /api/integrations/connect/submit` is
      // the HOSTED end-user form, reachable by someone outside the organization, and the remedy
      // (`SANDBOX_ADAPTER`) is the operator's deployment configuration. It is logged here instead.
      logger.warn("Connect login refused: this instance has no sandbox backend", {
        integrationId: execution.integrationId,
        remedy: SANDBOX_BACKEND_MISSING_DETAIL,
      });
      throw new ApiError({
        status: 409,
        code: "sandbox_backend_missing",
        title: "Conflict",
        detail:
          "This connection method is unavailable on this deployment. Contact your administrator.",
      });
    }
    const backend = this.backend ?? getSandboxBackend()!;
    // Prefix comes from the grant module so the mint site and the
    // `/internal/*` discriminator can never drift apart.
    const connectId = `${CONNECT_ID_PREFIX}${randomBytes(12).toString("hex")}`;
    const runToken = signRunToken(connectId);
    // Per-connect-run ephemeral key the sidecar seals the captured bundle with
    // (AES-256-GCM), and the token its result route answers behind. Held only
    // in this stack frame; never logged, serialized, or persisted.
    const resultKey = randomBytes(32);
    const sidecarAuthToken = mintSidecarAuthToken();

    const spec = await buildConnectLoginSpec(execution);

    try {
      // The connect run's ENTIRE authorization on `/internal/*`. There is no
      // `runs` row behind `connectId` and no agent manifest to walk, so the
      // grant is what the byte + credentials routes match against — one
      // integration, one concrete version, for as long as this
      // connect run lives. Written BEFORE the sidecar exists so its first call
      // already finds it, and revoked in the `finally` below.
      await writeConnectRunGrant(
        connectId,
        {
          orgId: execution.scope.orgId,
          integrationId: execution.integrationId,
          // `null` = a system integration or an unpublished draft (no version for the byte route
          // to look up). The grant then authorises ONLY that unversioned answer.
          version: spec.manifest.server?.version ?? null,
        },
        connectRunGrantTtlSeconds(this.timeoutMs),
      );

      const deadline = Date.now() + this.timeoutMs;
      const starting = backend.startSandbox({
        id: connectId,
        sidecar: {
          runToken,
          sidecarAuthToken,
          integrations: [spec],
          connectLoginSpec: spec,
          // → CONNECT_RESULT_KEY: the sidecar seals its result with this.
          connectResultKey: resultKey.toString("base64"),
        },
        workspace: false,
        resources: null,
        maxLifetimeSeconds: Math.ceil(this.timeoutMs / 1000) + CONNECT_LIFETIME_MARGIN_SECONDS,
      });
      // The start counts against the login's own deadline. Past it the login fails with its
      // ordinary timeout, and a start that settles later is stopped once it has.
      const started = await bounded(starting, this.timeoutMs);
      if (started === "timeout") {
        void starting.then(
          () => stopSandboxBounded(backend, connectId),
          () => {},
        );
        logger.warn("connect-run timed out while its sandbox started", {
          connectId,
          timeoutMs: this.timeoutMs,
        });
        throw loginTimedOut(this.timeoutMs);
      }
      const { controlUrl } = started;
      const result = await awaitConnectResult(
        controlUrl.replace(/\/+$/, ""),
        sidecarAuthToken,
        connectId,
        deadline,
        this.timeoutMs,
      );
      const bundle = readConnectResult(result, resultKey);
      logger.info("connect-run completed", {
        connectId,
        integrationId: execution.integrationId,
        authKey: execution.authKey,
      });
      return bundle;
    } finally {
      // Revoke the grant FIRST: past this line no token bearing `connectId`
      // authorises anything, whether the run succeeded, failed, or timed out.
      // The TTL is only the crash backstop for a process that never reaches
      // here.
      await deleteConnectRunGrant(connectId).catch((err) => {
        logger.error("connect-run: failed to revoke the authorization grant", {
          connectId,
          error: getErrorMessage(err),
        });
      });
      // Idempotent: also stops what a start that failed half-way left.
      await stopSandboxBounded(backend, connectId);
    }
  }
}

/**
 * Construct the production {@link ConnectToolExecutor}. Pass to
 * `resolveStrategy(auth, { connectToolExecutor })` so a `runAt: "link"`
 * connect.tool auth resolves to a working {@link OrchestratedStrategy}.
 */
export function createConnectRunExecutor(
  opts: ConnectRunExecutorOptions = {},
): ConnectToolExecutor {
  return new ConnectRunExecutor(opts);
}

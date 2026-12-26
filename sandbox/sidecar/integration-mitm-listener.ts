// SPDX-License-Identifier: Apache-2.0

/**
 * HTTPS MITM listener bound to a single integration's
 * credential payload (proposal §4.1.4 + §4.1.6).
 *
 * Wire flow:
 *
 *   [MCP subproc] --HTTP CONNECT host:port--> [listener:127.0.0.1:port]
 *                                                  | reply 200
 *                                                  v
 *                                          peek TLS ClientHello
 *                                                  v
 *                                          parse SNI host
 *                                                  v
 *                    SSRF floor + egress allowlist (SNI host, CONNECT port)
 *                                                  v
 *                                  mint leaf cert (per-SNI cache)
 *                                                  v
 *                          spawn / reuse Bun.serve {tls: leaf} per host:port
 *                                  on a unix socket in a 0700 directory
 *                                                  v
 *                                  relay raw bytes between inbound and
 *                                          the per-SNI Bun.serve
 *                                                  v
 *                                          Bun.serve.fetch(req) →
 *                              egress allowlist (full URL, else 403) →
 *                                       {@link planMitmAction}
 *                                                  v
 *                                  strip headers + inject credential
 *                                                  v
 *                              fetch upstream https://SNI:CONNECT-port
 *                                                  v
 *                       (401 on an injected auth → /refresh; retry once if rotated)
 *                                                  v
 *                                          response back over TLS
 *
 * Why per-SNI Bun.serve instances:
 *   `tls.createServer({SNICallback})` is broken in Bun (the callback
 *   never fires and `secureConnection` never emits). Bun.serve with
 *   pre-baked TLS material works reliably. We parse the SNI out of the
 *   first TLS record manually, mint the matching leaf, lazily start a
 *   Bun.serve per distinct host, and relay raw bytes between the
 *   inbound CONNECT-tunneled socket and the matching SNI server. Each
 *   Bun.serve is cheap (~one unix socket + cert context) and lives
 *   for the rest of the integration's run.
 *
 * Why unix sockets: a per-SNI server injects credentials into whatever reaches
 * it, and only the outer listener checks the peer. On a loopback TCP port any
 * process sharing the loopback (another runner of the Firecracker guest)
 * could find it and borrow this integration's
 * credentials. The sockets live in a directory created 0700 for the sidecar,
 * so only the sidecar's own relay can connect.
 *
 * What this listener does NOT do:
 *   - No HTTP-non-CONNECT proxying. MCP servers use HTTPS_PROXY and
 *     emit CONNECT; non-CONNECT is rejected with 405 to surface
 *     misconfiguration early.
 *   - No WebSocket upgrade pass-through (MCP integrations talk JSON-RPC
 *     over HTTPS; WS would need its own design).
 *   - No keep-alive on the upstream request — `Connection: close` so
 *     each call flows through a fresh fetch.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { createServer as netCreateServer, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isBlockedHost,
  peerAddress,
  peerAdmitted,
  readRequestBodyBounded,
  resolveAndCheckHost,
  ssrfFloorFor,
  API_CALL_TIMEOUT_MS,
  type AuthorityPolicy,
  type HostResolver,
  type PeerCheck,
  type RunnerEgressPolicy,
} from "./helpers.ts";
import type {
  HttpDeliveryPlan,
  IntegrationCredentialsPayload,
} from "@appstrate/connect/integration-credentials";
import {
  planMitmAction,
  type MitmAction,
  type MitmRequestContext,
} from "@appstrate/connect/integration-mitm-planner";
import {
  beyondBoundReason,
  credentialStaysWithinBound,
  HOP_BY_HOP_HEADERS,
  injectedQueryCredential,
  redactQueryCredential,
  RequestTemplateError,
  substituteRequest,
  UnencodableInputError,
  unresolvedPlaceholders,
} from "@appstrate/afps-runtime/resolvers";
import {
  isHostUnboundedUriPattern,
  matchesAuthorizedUriSpec,
  type EgressPolicy,
} from "@appstrate/afps-shared/authorized-uris";
import { guardedFetch, SsrfBlockedError } from "@appstrate/afps-shared/guarded-fetch";
import {
  assertHttpFieldValue,
  UnencodableParameterError,
  UnsendableValueError,
  withQueryParameter,
  type QueryCredential,
} from "@appstrate/afps-shared/delivery-http";
import { findCause } from "@appstrate/core/error-cause";
import type { CertMinter } from "./integration-cert-minter.ts";
import { connectRefusal, proxyStatus, type ProxyRefusal } from "./connect-tunnel.ts";
import type { CallJournal, DispatchedCall } from "./call-reporter.ts";

// ─────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────

/**
 * The active connect-login transient-input window, as surfaced by
 * {@link MitmCredentialSource.activeInputs}. Carries BOTH the `{{key}}`
 * substitution bag AND the acquiring auth's `authorizedUris` envelope so the
 * listener can bind the substitution to authorized targets only — the
 * transient login secret must NEVER be substituted into a request bound for an
 * off-allowlist host (exfiltration to an arbitrary origin the login tool
 * chose).
 */
export interface ActiveConnectInputs {
  /** Transient `{{key}}` → value substitutions (the raw login secret). */
  inputs: Record<string, string>;
  /**
   * Authorized-URI specs the acquiring auth declared. Substitution fires ONLY
   * for a target matching one of these (via {@link matchesAuthorizedUriSpec}).
   */
  authorizedUris: readonly string[];
}

export interface MitmCredentialSource {
  current(): IntegrationCredentialsPayload;
  deliveryPlans(): Readonly<Record<string, HttpDeliveryPlan>>;
  /**
   * Force a refresh after an upstream 401 (or a connect.tool re-login). Returns
   * true when the credential was rotated / re-minted (the listener retries the
   * request once). The platform `/refresh` it calls flags the connection
   * needsReconnection on a terminal failure, so a false result just means
   * "don't retry" — the dead-credential bookkeeping is platform-side.
   * `credentialRevision` is the one {@link current} carried when the call was built.
   */
  refreshOnUnauthorized?(authKey: string, credentialRevision: string | undefined): Promise<boolean>;
  /**
   * connect.tool mid-run re-login (P3) — when this returns true for
   * `(authKey, status)`, the listener treats `status` as a re-acquire trigger:
   * it calls {@link refreshOnUnauthorized} (which routes to the registered
   * re-login handler), rebuilds the action with the fresh session, and retries
   * the request once — even when the response wasn't a 401.
   */
  shouldReauth?(authKey: string, status: number): boolean;
  /**
   * True when a connect.tool re-login handler is registered for `authKey` (any
   * trigger status). Lets the listener leave a 401 that the manifest's
   * `reauth_on` deliberately EXCLUDES untouched, rather than mistaking the
   * session auth for a dead static credential and replaying / flagging it.
   * Optional — sources without it behave as a plain static credential.
   */
  hasReloginHandler?(authKey: string): boolean;
  /**
   * Connect-login primitive (P1) — when this returns a non-null bag, the
   * listener substitutes `{{key}}` placeholders into the outbound URL,
   * body, and inbound header values BEFORE building the credential action
   * (so the integration's login tool delivers the user's transient login
   * secret proxy-side, never as tool input). Optional — with a source that
   * doesn't implement it, nothing is substituted.
   *
   * The returned window carries the acquiring auth's `authorizedUris` so the
   * listener binds substitution to authorized targets only (see
   * {@link ActiveConnectInputs}).
   */
  activeInputs?(): ActiveConnectInputs | null;
  /** Input `field` of a login request to `url` could not be encoded: recorded for the login. */
  refuseActiveInput?(field: string, url: string): void;
}

interface CreateMitmListenerOptions {
  minter: CertMinter;
  credentials: MitmCredentialSource;
  /** Host to bind. Defaults to `"127.0.0.1"`. */
  host?: string;
  /** Upstream transport for tests; it disables the address pin. Omitted = pinned global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Injectable DNS resolver for the rebind guard, at CONNECT and on each
   * upstream request (tests stub it so non-resolving `*.local` SNI hosts
   * pass; production uses the system resolver). Only consulted for
   * non-IP-literal hosts.
   */
  resolveHostFn?: HostResolver;
  /** Telemetry sink — non-fatal events surface here. */
  onEvent?: (event: MitmListenerEvent) => void;
  /** The connection's egress allowlist — SNI at TLS level, the full URL per request. */
  egressPolicy: RunnerEgressPolicy;
  /** Only the owning runner may connect. */
  isPeerAllowed: PeerCheck;
  /** Where each forwarded request is journaled; `null` in a connect run, which has no run row. */
  journal: CallJournal | null;
  /** The run a request arriving now is made for (`RunnerTurns.current`). */
  callingRun?: () => string | undefined;
}

export type MitmListenerEvent =
  | { kind: "connect-accepted"; host: string; port: number }
  | { kind: "connect-rejected"; reason: string; host?: string; port?: number; peer?: string }
  | {
      kind: "request-forwarded";
      url: string;
      method: string;
      status: number;
      authKey: string | null;
      retried: boolean;
      /**
       * Whether the planner produced a credential to inject (i.e. the auth
       * matched the URL AND the resolved credential value was non-empty).
       * The value itself is NEVER surfaced — `true`/`false` only — so a
       * platform operator reading the log line can tell a missing-auth
       * scenario apart from an upstream 401 in a single glance.
       */
      credentialInjected: boolean;
    }
  | { kind: "request-refused"; url: string; reason: string }
  | { kind: "tls-error"; error: string }
  | { kind: "upstream-error"; url: string; error: string }
  | { kind: "internal-error"; url: string; error: string };

export interface MitmListenerHandle {
  /** Rejects if the listener cannot come up, leaving nothing bound or on disk. */
  readonly ready: Promise<void>;
  address(): { host: string; port: number };
  proxyUrl(): string;
  close(): Promise<void>;
}

/** The upstream transport: one request, its redirect returned unfollowed. The listener's own is
 * SSRF-guarded; one handed to {@link handleInnerRequest} directly (tests) is used as given. */
type UpstreamFetch = (url: string, init: RequestInit) => Promise<Response>;

/** An inner TLS server (one per upstream authority), reachable only through its unix socket. */
interface InnerTlsServer {
  socketPath: string;
  stop(): void;
}

// ─────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────

export function createIntegrationMitmListener(
  options: CreateMitmListenerOptions,
): MitmListenerHandle {
  const host = options.host ?? "127.0.0.1";
  // Ephemeral port (0 → kernel-assigned, read back from `address()` after `ready`).
  const port = 0;
  const maxRequestBytes = 10 * 1024 * 1024; // 10 MiB inner-request body cap.
  // Each upstream request connects to the address the guard validated for it, the name kept on
  // `Host` and the TLS identity. An injected `fetch` (tests) owns its transport: checked, not pinned.
  const fetchFn: UpstreamFetch = (url, init) => {
    // No redirect is followed, so `url` is the only hop the guard judges: the floor is its own.
    const target = new URL(url);
    const targetPort = Number(target.port) || 443;
    return guardedFetch(url, init, {
      followRedirects: false,
      fetchImpl: options.fetch,
      resolve: options.resolveHostFn,
      blockedHost: ssrfFloorFor(options.egressPolicy, target.hostname, targetPort, isBlockedHost),
    });
  };
  const emit = options.onEvent ?? (() => {});

  // Inner servers keyed by upstream authority: the inner request carries no
  // trace of the tunnel it came through, so the server itself must know the
  // port the runner asked for. Their sockets live in one 0700
  // directory, named by a counter, not the authority: AF_UNIX paths cap near
  // 104 bytes.
  const tlsServers = new Map<string, Promise<InnerTlsServer>>();
  const socketDir = mkdtemp(join(tmpdir(), "mitm-"));
  let socketCount = 0;

  const getOrCreateTlsServer = (sniHost: string, port: number): Promise<InnerTlsServer> => {
    const authority = upstreamAuthority(sniHost, port);
    const cached = tlsServers.get(authority);
    if (cached) return cached;
    const p = (async () => {
      const socketPath = join(await socketDir, `${socketCount++}.sock`);
      const leaf = await options.minter.mintForHost(sniHost);
      const bun = (
        globalThis as unknown as {
          Bun?: {
            serve: (opts: {
              unix: string;
              maxRequestBodySize: number;
              tls: { cert: string; key: string };
              development: boolean;
              fetch: (req: Request) => Promise<Response>;
              error: () => Response;
            }) => { stop(): void };
          };
        }
      ).Bun;
      if (!bun) {
        throw new Error("MITM listener requires the Bun runtime (Bun.serve)");
      }
      const server = bun.serve({
        unix: socketPath,
        // Bun defaults to 128 MiB, an order of magnitude above the cap this
        // listener actually enforces — and the sidecar's whole cgroup is
        // 256 MiB. Pinning it to the business cap makes the runtime itself
        // drop an over-sized body at the socket, before any of it reaches
        // `handleInnerRequest`.
        maxRequestBodySize: maxRequestBytes,
        tls: { cert: leaf.certPem, key: leaf.keyPem },
        // Never Bun's development error page: it embeds the error's message (a header value
        // included) and source paths.
        development: false,
        error: () => new Response("MITM listener: internal error", { status: 500 }),
        fetch: (req) => {
          const { journal } = options;
          // Read on arrival: the turn may have passed by the time the upstream answers.
          const runToken = options.callingRun?.();
          return handleInnerRequest(
            req,
            authority,
            options.credentials,
            fetchFn,
            maxRequestBytes,
            emit,
            options.egressPolicy,
            journal && runToken !== undefined ? (call) => journal({ ...call, runToken }) : journal,
          );
        },
      });
      return { socketPath, stop: () => server.stop() };
    })().catch((err) => {
      // Don't let a transient mint/bring-up failure poison this host for the
      // rest of the run: evict the rejected promise so the next CONNECT retries.
      tlsServers.delete(authority);
      throw err;
    });
    tlsServers.set(authority, p);
    return p;
  };

  // Outer TCP server: parse CONNECT, peek ClientHello for SNI, relay
  // to the per-SNI Bun.serve.
  const tcpServer = netCreateServer((rawSocket: Socket) => {
    // Peer gate, started at accept.
    const admitted = peerAdmitted(rawSocket, options.isPeerAllowed);
    // `netCreateServer`'s handler is void-returning, so nothing in the runtime
    // observes this promise. `handleInboundConnection` awaits the SSRF/DNS
    // resolver and the ClientHello reads, none of which is inside a try — one
    // rejection there is an unhandled rejection, which in Bun takes the whole
    // sidecar down and with it the run it is proxying for. Route it through the
    // same `tls-error` + destroy path the function's own failure branches use,
    // so a bad connection kills the connection and nothing else.
    handleInboundConnection(rawSocket, {
      admitted,
      egressPolicy: options.egressPolicy,
      resolveTlsServer: async (sniHost, port) => getOrCreateTlsServer(sniHost, port),
      emit,
      resolveHostFn: options.resolveHostFn,
    }).catch((err: unknown) => {
      emit({ kind: "tls-error", error: `connection handler failed: ${errorClass(err)}` });
      rawSocket.destroy();
    });
  });

  const listening = new Promise<void>((res, rej) => {
    tcpServer.once("error", rej);
    tcpServer.listen(port, host, () => {
      tcpServer.off("error", rej);
      // A later server-level fault (EMFILE on accept, …) must not become an uncaught throw.
      tcpServer.on("error", (err) =>
        emit({ kind: "tls-error", error: `listener: ${errorClass(err)}` }),
      );
      res();
    });
  });
  // The caller registers the listener for teardown only once `ready` settles,
  // so a half-up listener tears down whatever half came up.
  const ready = Promise.allSettled([listening, socketDir]).then(async ([listen, dir]) => {
    if (listen.status === "fulfilled" && dir.status === "fulfilled") return;
    if (listen.status === "fulfilled") {
      await new Promise<void>((res) => tcpServer.close(() => res()));
    }
    if (dir.status === "fulfilled") await rm(dir.value, { recursive: true, force: true });
    throw listen.status === "rejected" ? listen.reason : (dir as PromiseRejectedResult).reason;
  });

  return {
    ready,
    address() {
      const addr = tcpServer.address();
      if (addr && typeof addr === "object") {
        return { host: addr.address, port: addr.port };
      }
      return { host, port };
    },
    proxyUrl() {
      const addr = tcpServer.address();
      if (addr && typeof addr === "object") {
        return `http://${addr.address}:${addr.port}`;
      }
      return `http://${host}:${port}`;
    },
    async close() {
      await new Promise<void>((res) => {
        tcpServer.close(() => res());
      });
      for (const promise of tlsServers.values()) {
        try {
          const server = await promise;
          server.stop();
        } catch {
          // ignore — server never started
        }
      }
      tlsServers.clear();
      const dir = await socketDir.catch(() => null);
      if (dir !== null) await rm(dir, { recursive: true, force: true });
    },
  };
}

// ─────────────────────────────────────────────
// Inbound connection handler
// ─────────────────────────────────────────────

async function handleInboundConnection(
  rawSocket: Socket,
  deps: {
    admitted: Promise<boolean>;
    egressPolicy: AuthorityPolicy;
    resolveTlsServer: (sniHost: string, port: number) => Promise<InnerTlsServer>;
    emit: (event: MitmListenerEvent) => void;
    resolveHostFn?: HostResolver;
  },
): Promise<void> {
  const { emit, resolveHostFn } = deps;
  rawSocket.on("error", () => {
    // Per-connection handlers own teardown.
  });

  // Arm a read timeout for the CONNECT-preamble + ClientHello phase. A silent
  // or stalled client must not pin a socket + pending promise for the whole
  // run. Disarmed once we switch to raw relay (the tunnel is legitimately
  // long-lived). `destroy()` fires `close`, which settles the read promises.
  const HANDSHAKE_READ_TIMEOUT_MS = 30_000;
  rawSocket.setTimeout(HANDSHAKE_READ_TIMEOUT_MS, () => {
    emit({ kind: "connect-rejected", reason: "handshake read timeout" });
    rawSocket.destroy();
  });

  // 1. Parse the CONNECT preamble.
  let preamble = Buffer.alloc(0);
  const MAX_PREAMBLE = 8 * 1024;
  const result = await new Promise<
    | { ok: true; host: string; port: number; remainder: Buffer }
    | { ok: false; reply: string; reason: string }
  >((resolve) => {
    const onClose = () => {
      rawSocket.off("data", onData);
      resolve({ ok: false, reply: "", reason: "socket closed before CONNECT preamble" });
    };
    rawSocket.once("close", onClose);
    const onData = (chunk: Buffer) => {
      preamble = Buffer.concat([preamble, chunk]);
      if (preamble.length > MAX_PREAMBLE) {
        rawSocket.off("data", onData);
        rawSocket.off("close", onClose);
        resolve({
          ok: false,
          reply: "HTTP/1.1 400 Bad Request\r\n\r\n",
          reason: "preamble too large",
        });
        return;
      }
      const end = preamble.indexOf("\r\n\r\n");
      if (end === -1) return;
      rawSocket.off("data", onData);
      rawSocket.off("close", onClose);
      const headers = preamble.subarray(0, end).toString("utf-8");
      const remainder = preamble.subarray(end + 4);
      const firstLine = headers.split("\r\n")[0] ?? "";
      const m = firstLine.match(/^CONNECT\s+(\S+)\s+HTTP\/1\.\d$/);
      if (!m) {
        resolve({
          ok: false,
          reply: "HTTP/1.1 405 Method Not Allowed\r\n\r\n",
          reason: `non-CONNECT request: '${firstLine.slice(0, 80)}'`,
        });
        return;
      }
      const parsed = parseHostPort(m[1] ?? "");
      if (!parsed) {
        resolve({
          ok: false,
          reply: "HTTP/1.1 400 Bad Request\r\n\r\n",
          reason: `invalid host:port '${m[1]}'`,
        });
        return;
      }
      resolve({ ok: true, host: parsed.host, port: parsed.port, remainder });
    };
    rawSocket.on("data", onData);
  });

  if (!(await deps.admitted)) {
    rawSocket.write(connectRefusal("http_request_denied"));
    rawSocket.destroy();
    emit({ kind: "connect-rejected", reason: "peer-not-allowed", peer: peerAddress(rawSocket) });
    return;
  }
  if (!result.ok) {
    rawSocket.write(result.reply);
    rawSocket.destroy();
    emit({ kind: "connect-rejected", reason: result.reason });
    return;
  }

  rawSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  emit({ kind: "connect-accepted", host: result.host, port: result.port });

  // 2. Peek the TLS ClientHello to extract SNI. We must NOT lose any
  //    bytes — every byte of the ClientHello goes downstream to the
  //    per-SNI server so the handshake completes there.
  let clientHello = result.remainder;
  if (clientHello.length === 0 || extractSni(clientHello) === null) {
    try {
      clientHello = await collectUntilSniParses(rawSocket, clientHello);
    } catch (err) {
      emit({ kind: "tls-error", error: `ClientHello read failed: ${errorClass(err)}` });
      rawSocket.destroy();
      return;
    }
  }

  const sniHost = extractSni(clientHello);
  if (!sniHost) {
    emit({ kind: "tls-error", error: "could not extract SNI from ClientHello" });
    rawSocket.destroy();
    return;
  }

  // SSRF floor: refuse to mint a leaf or relay for a blocked target (cloud
  // IMDS, RFC1918, loopback, link-local, …). The SNI host is controlled by
  // the untrusted integration MCP code, and the sidecar's egress reaches the
  // host network + cloud metadata — so this must run BEFORE any cert mint.
  // Mirrors the credential-proxy SSRF guard.
  //
  // Literal layer first (cheap, no DNS) … an exempt target fails both layers only if it is the
  // sidecar itself.
  const ssrfFloor = ssrfFloorFor(deps.egressPolicy, sniHost, result.port, isBlockedHost);
  if (ssrfFloor(sniHost)) {
    emit({ kind: "tls-error", error: `SNI host blocked by SSRF policy: ${sniHost}` });
    rawSocket.destroy();
    return;
  }
  // … then the egress allowlist (no cert mint, no DNS for an unauthorized host).
  // The upstream is the SNI host on the port the runner CONNECTed to.
  if (!deps.egressPolicy.allowsAuthority(sniHost, result.port)) {
    emit({ kind: "connect-rejected", reason: "not-authorized", host: sniHost, port: result.port });
    rawSocket.destroy();
    return;
  }
  // … then the DNS-rebind layer: a public-looking SNI name whose A/AAAA
  // record points inside must not get a minted leaf either. Fail closed on
  // resolution failure. This check gates the leaf only: each upstream request
  // resolves again and connects to the address it validated (`guardedFetch`).
  const sniCheck = await resolveAndCheckHost(sniHost, {
    resolve: resolveHostFn,
    isBlockedHostFn: ssrfFloor,
  });
  if (sniCheck.blocked) {
    const why =
      sniCheck.reason === "resolution-failed"
        ? `SNI host DNS resolution failed (fail closed): ${sniHost}`
        : `SNI host resolves into a blocked range (DNS rebind): ${sniHost}`;
    emit({ kind: "tls-error", error: why });
    rawSocket.destroy();
    return;
  }

  // 3. Resolve (or lazily start) the per-SNI Bun.serve.
  let tlsServer: InnerTlsServer;
  try {
    tlsServer = await deps.resolveTlsServer(sniHost, result.port);
  } catch (err) {
    emit({ kind: "tls-error", error: `tls bring-up failed: ${errorClass(err)}` });
    rawSocket.destroy();
    return;
  }

  // 4. Relay raw bytes. We have to write the captured ClientHello to
  //    the upstream first, then pipe both directions. Disarm the handshake
  //    read timeout — the tunnel is now legitimately long-lived.
  rawSocket.setTimeout(0);
  const upstream = netConnect(tlsServer.socketPath, () => {
    if (clientHello.length > 0) upstream.write(clientHello);
    rawSocket.pipe(upstream);
    upstream.pipe(rawSocket);
  });
  upstream.on("error", (err) => {
    emit({ kind: "tls-error", error: `tls relay error: ${errorClass(err)}` });
    rawSocket.destroy();
  });
  rawSocket.on("close", () => upstream.destroy());
  upstream.on("close", () => rawSocket.destroy());
}

/**
 * Read more bytes from the raw socket until `extractSni` succeeds OR
 * the buffer exceeds 16 KiB (TLS record max payload, sentinel). The
 * accumulated buffer is returned and the data listener is detached
 * before we pipe to upstream.
 */
export async function collectUntilSniParses(rawSocket: Socket, seed: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = seed;
    const MAX = 16 * 1024;
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX) {
        rawSocket.off("data", onData);
        resolve(buf); // give up — extract returns null, caller errors out
        return;
      }
      if (extractSni(buf) !== null) {
        rawSocket.off("data", onData);
        resolve(buf);
      }
    };
    rawSocket.on("data", onData);
    rawSocket.on("error", reject);
    // A FIN ends the preamble as surely as a close: no SNI will follow.
    for (const event of ["end", "close"]) {
      rawSocket.once(event, () => reject(new Error("socket closed before SNI")));
    }
  });
}

// ─────────────────────────────────────────────
// TLS ClientHello SNI parser
// ─────────────────────────────────────────────

/**
 * Extract the SNI hostname from a TLS ClientHello record. Returns the
 * host string (lowercased) or `null` when the buffer doesn't yet
 * contain enough data or the message isn't a ClientHello.
 *
 * Structure (RFC 8446 §4.1.2 + RFC 6066 §3):
 *
 *   TLSPlaintext:
 *     uint8 ContentType (0x16 = handshake)
 *     uint16 ProtocolVersion
 *     uint16 length
 *     opaque fragment[length]
 *
 *   Handshake (within fragment):
 *     uint8 type (0x01 = ClientHello)
 *     uint24 length
 *     ClientHello body
 *
 *   ClientHello body:
 *     uint16 legacy_version
 *     32 bytes random
 *     uint8 session_id_len, opaque session_id
 *     uint16 cipher_suites_len, opaque cipher_suites
 *     uint8 compression_methods_len, opaque compression_methods
 *     uint16 extensions_len, opaque extensions
 *
 *   Extension:
 *     uint16 type (0x0000 = server_name)
 *     uint16 length
 *     opaque data
 *
 *   ServerNameList (extension data when type=0x0000):
 *     uint16 list_length
 *     ServerName{ uint8 name_type (0x00=host_name), uint16 host_len, opaque host_name }
 */
export function extractSni(buf: Buffer): string | null {
  let p: number;
  // TLS record header
  if (buf.length < 5) return null;
  if (buf[0] !== 0x16) return null;
  const recordLen = buf.readUInt16BE(3);
  p = 5;
  if (buf.length < 5 + recordLen) return null;

  // Handshake header
  if (buf.length < p + 4) return null;
  if (buf[p] !== 0x01) return null; // ClientHello
  p += 4;

  // Body
  // legacy_version (2) + random (32)
  if (buf.length < p + 34) return null;
  p += 34;

  // session_id
  if (buf.length < p + 1) return null;
  const sidLen = buf[p]!;
  p += 1 + sidLen;

  // cipher_suites
  if (buf.length < p + 2) return null;
  const csLen = buf.readUInt16BE(p);
  p += 2 + csLen;

  // compression_methods
  if (buf.length < p + 1) return null;
  const cmLen = buf[p]!;
  p += 1 + cmLen;

  // extensions
  if (buf.length < p + 2) return null;
  const extTotal = buf.readUInt16BE(p);
  p += 2;
  const extEnd = p + extTotal;
  if (buf.length < extEnd) return null;

  while (p + 4 <= extEnd) {
    const extType = buf.readUInt16BE(p);
    const extLen = buf.readUInt16BE(p + 2);
    const extStart = p + 4;
    if (extStart + extLen > extEnd) return null;
    if (extType === 0x0000) {
      // server_name extension
      let q = extStart;
      if (q + 2 > extStart + extLen) return null;
      const listLen = buf.readUInt16BE(q);
      q += 2;
      const listEnd = q + listLen;
      if (listEnd > extStart + extLen) return null;
      while (q + 3 <= listEnd) {
        const nameType = buf[q]!;
        const hostLen = buf.readUInt16BE(q + 1);
        const hostStart = q + 3;
        if (hostStart + hostLen > listEnd) return null;
        if (nameType === 0x00) {
          return buf
            .subarray(hostStart, hostStart + hostLen)
            .toString("utf-8")
            .toLowerCase();
        }
        q = hostStart + hostLen;
      }
    }
    p = extStart + extLen;
  }
  return null;
}

// ─────────────────────────────────────────────
// Connect-login transient-input substitution (P1)
// ─────────────────────────────────────────────

/**
 * Result of {@link applyConnectInputSubstitution}: either the substituted
 * request parts, or a fail-closed marker carrying the first unresolved
 * placeholder name (`failed`) or the input that cannot be encoded (`refused`).
 */
type ConnectInputSubstitutionResult =
  | { url: string; bodyText: string | null; headers: Record<string, string> }
  | { failed: string }
  | { refused: string }
  | { unsubstitutable: string };

/**
 * Pure, unit-testable helper for connect-login transient-input
 * substitution: `substituteRequest` over the URL, body, and each header
 * value using `inputs`.
 *
 * Fail-closed contract: a `{{name}}` that `inputs` does not hold returns
 * `{ failed: <name> }` rather than forwarding a half-substituted request
 * upstream; `{ refused: <name> }` is a value the request cannot carry, `{ unsubstitutable }` a body no encoder covers.
 * A request with no placeholders is returned verbatim.
 */
export function applyConnectInputSubstitution(
  parts: { url: string; bodyText: string | null; headers: Record<string, string> },
  inputs: Record<string, string>,
): ConnectInputSubstitutionResult {
  for (const template of [parts.url, parts.bodyText ?? "", ...Object.values(parts.headers)]) {
    const [missing] = unresolvedPlaceholders(template, inputs);
    if (missing !== undefined) return { failed: missing };
  }
  try {
    const { url, headers, body } = substituteRequest(
      { url: parts.url, headers: parts.headers, body: parts.bodyText },
      inputs,
    );
    return { url, bodyText: body, headers };
  } catch (err) {
    if (err instanceof UnencodableInputError) return { refused: err.field };
    if (err instanceof RequestTemplateError) return { unsubstitutable: err.message };
    throw err;
  }
}

/**
 * True when `url` matches at least one of the acquiring auth's authorized-URI
 * specs — the guard that binds transient-secret substitution to authorized
 * targets. Empty allowlist matches nothing (fail-closed): a connect-login must
 * declare the login endpoint in its auth's URL envelope.
 */
function targetWithinAuthorizedUris(url: string, authorizedUris: readonly string[]): boolean {
  for (const spec of authorizedUris) {
    if (matchesAuthorizedUriSpec(spec, url)) return true;
  }
  return false;
}

// ─────────────────────────────────────────────
// Inner-request handler — Bun.serve fetch callback
// ─────────────────────────────────────────────

/**
 * The per-authority `Bun.serve` fetch callback. `authority` is the upstream
 * `host` or `host:port` ({@link upstreamAuthority}). Exported (like
 * {@link extractSni}) so the body-cap and strip/inject behaviour can be
 * exercised directly, without standing up TLS. An unexpected throw is a fixed
 * 500 and an event naming the error's class only: a message may quote a value.
 */
export async function handleInnerRequest(
  req: Request,
  authority: string,
  credentials: MitmCredentialSource,
  fetchFn: UpstreamFetch,
  maxRequestBytes: number,
  emit: (event: MitmListenerEvent) => void,
  egressPolicy: Pick<EgressPolicy, "allowsUrl">,
  journal: CallJournal | null,
): Promise<Response> {
  try {
    return await forwardInnerRequest(
      req,
      authority,
      credentials,
      fetchFn,
      maxRequestBytes,
      emit,
      egressPolicy,
      journal,
    );
  } catch (err) {
    emit({ kind: "internal-error", url: eventUrl(req, authority), error: errorClass(err) });
    return new Response("MITM listener: internal error", { status: 500 });
  }
}

/** What events name: the path before login substitution, no query (either may hold a secret). */
function eventUrl(req: Request, authority: string): string {
  return `https://${authority}${URL.canParse(req.url) ? new URL(req.url).pathname : ""}`;
}

async function forwardInnerRequest(
  req: Request,
  authority: string,
  credentials: MitmCredentialSource,
  fetchFn: UpstreamFetch,
  maxRequestBytes: number,
  emit: (event: MitmListenerEvent) => void,
  egressPolicy: Pick<EgressPolicy, "allowsUrl">,
  journal: CallJournal | null,
): Promise<Response> {
  // Re-build the upstream URL from the tunnel's authority + request path. Bun
  // gives us an absolute URL whose origin names our inner listener, not the
  // upstream.
  const incoming = new URL(req.url);
  let targetUrl = `https://${authority}${incoming.pathname}${incoming.search}`;
  const url = eventUrl(req, authority);

  // Read the body up-front. Connect-login substitution (below) may need
  // to rewrite it, and the planner check must run on the SUBSTITUTED url.
  let body: Buffer = Buffer.alloc(0);
  if (req.body) {
    // Refuse on the DECLARED length first, so a multi-hundred-MiB POST is never
    // resident in the sidecar's cgroup just to be rejected. A lying/absent
    // Content-Length is caught by the bounded read below, which cancels the
    // stream the moment the cap is crossed.
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxRequestBytes) {
      emit({ kind: "request-refused", url, reason: "body too large" });
      return new Response("MITM listener: request body exceeds limit", { status: 413 });
    }
    try {
      const bytes = await readRequestBodyBounded(req, maxRequestBytes);
      if (bytes === "exceeded") {
        emit({ kind: "request-refused", url, reason: "body too large" });
        return new Response("MITM listener: request body exceeds limit", { status: 413 });
      }
      // View over the exact-size buffer — no second copy of the body.
      body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch (err) {
      emit({
        kind: "request-refused",
        url,
        reason: `body read: ${errorClass(err)}`,
      });
      return new Response("MITM listener: body read error", { status: 400 });
    }
  }

  // The Headers we forward downstream. When a connect-login is in flight we
  // replace the inbound values with their substituted counterparts so the
  // raw login secret leaves the sidecar only toward the upstream. The upstream's
  // response is relayed as is: a login endpoint that echoes its input returns
  // it to the tool (known residual, tracked separately).
  let headersForOutbound = req.headers;

  // Connect-login transient-input substitution (P1). Runs BEFORE
  // `planMitmAction`, so the credential header only materialises for a
  // request that will actually be forwarded. Fail-closed: an unresolved
  // placeholder refuses the request rather than forwarding a
  // half-substituted literal upstream.
  //
  // SECURITY (bind to authorizedUris): the transient secret is substituted
  // ONLY when the request targets one of the acquiring auth's authorized URIs.
  // Without this bound, an untrusted login tool could aim a `{{secret}}`
  // request at an arbitrary host and exfiltrate the secret off-target. A
  // request outside those URIs is never substituted (any `{{...}}` literal it
  // carries stays a literal — a placeholder name, never the secret value).
  // A request inside them that a secret would be substituted into is refused
  // when an entry leaves the host to the caller: the injection rule
  // (`buildAction` below) binds a login secret too.
  const active = credentials.activeInputs?.() ?? null;
  if (active && targetWithinAuthorizedUris(targetUrl, active.authorizedUris)) {
    const inboundHeaders: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      inboundHeaders[k] = v;
    });
    const bodyText = body.byteLength > 0 ? body.toString("utf-8") : null;
    const result = applyConnectInputSubstitution(
      { url: targetUrl, bodyText, headers: inboundHeaders },
      active.inputs,
    );
    if ("failed" in result) {
      emit({ kind: "request-refused", url, reason: "unresolved login placeholder" });
      return new Response("MITM listener: unresolved login placeholder", { status: 400 });
    }
    if ("unsubstitutable" in result) {
      emit({ kind: "request-refused", url, reason: "login request not substitutable" });
      return new Response(`MITM listener: ${result.unsubstitutable}`, { status: 400 });
    }
    if ("refused" in result) {
      credentials.refuseActiveInput?.(result.refused, targetUrl);
      emit({ kind: "request-refused", url, reason: LOGIN_INPUT_NOT_CARRIED });
      return new Response(`MITM listener: ${LOGIN_INPUT_NOT_CARRIED}`, { status: 403 });
    }
    const substituted =
      result.url !== targetUrl ||
      result.bodyText !== bodyText ||
      Object.entries(result.headers).some(([k, v]) => v !== inboundHeaders[k]);
    const refusal = substituted
      ? credentialBoundRefusal(result.url, active.authorizedUris, url)
      : null;
    if (refusal) {
      emit({ kind: "request-refused", url, reason: refusal.reason });
      return refusedBy(refusal.body, "http_request_denied");
    }
    targetUrl = result.url;
    if (result.bodyText !== null) body = Buffer.from(result.bodyText, "utf-8");
    // Field values all: the literal parts passed Bun's parser, `substituteRequest` checked the rest.
    const subbed = new Headers();
    for (const [k, v] of Object.entries(result.headers)) subbed.set(k, v);
    headersForOutbound = subbed;
  }

  // Hard egress allowlist on the FINAL url (substitution above may rewrite
  // it): an unauthorized request is refused, never forwarded un-injected.
  if (!egressPolicy.allowsUrl(targetUrl)) {
    emit({ kind: "request-refused", url, reason: "not-authorized" });
    return refusedBy("MITM listener: target not authorized", "http_request_denied");
  }

  const callerHeaderNames: string[] = [];
  headersForOutbound.forEach((_v, k) => callerHeaderNames.push(k));

  // The api_call rule (`credentialUrlPolicy`), applied to every build: the first attempt and the
  // post-refresh replay alike.
  type PlannedAction = MitmAction & { credentialRevision: string | undefined };
  const buildAction = (): { action: PlannedAction } | { refusal: BoundRefusal } => {
    const ctx: MitmRequestContext = {
      url: targetUrl,
      headerNames: callerHeaderNames,
      deliveryPlans: credentials.deliveryPlans(),
    };
    const held = credentials.current();
    const planned = { ...planMitmAction(ctx, held), credentialRevision: held.credentialRevision };
    const bound = planned.matchedAuth?.authorizedUris;
    const refusal =
      planned.injection.kind === "inject" && bound
        ? credentialBoundRefusal(targetUrl, bound, url)
        : null;
    if (refusal) {
      emit({ kind: "request-refused", url, reason: refusal.reason });
      return { refusal };
    }
    return { action: planned };
  };

  const built = buildAction();
  if ("refusal" in built) return refusedBy(built.refusal.body, "http_request_denied");
  const { action } = built;

  const first = buildOutbound(headersForOutbound, authority, action);
  if ("invalid" in first) {
    emit({ kind: "request-refused", url, reason: first.invalid });
    return new Response(`MITM listener: ${first.invalid}`, { status: 403 });
  }

  // A query credential exists on the sent URL alone: `targetUrl`, which every check judges, is
  // without it, and so is the response from here on.
  const send = async ({ headers, queryCredential }: Outbound): Promise<Response> => {
    const sentUrl = queryCredential
      ? withQueryParameter(targetUrl, queryCredential.name, queryCredential.value)
      : targetUrl;
    const answer = await fetchFn(sentUrl, {
      method: req.method,
      headers,
      ...(body.byteLength > 0 ? { body } : {}),
      signal: AbortSignal.timeout(API_CALL_TIMEOUT_MS),
    });
    return queryCredential ? redactQueryCredential(answer, queryCredential) : answer;
  };

  // One row per forwarded request, its host as the runner addressed it (the tunnel's authority,
  // before any login substitution): the final attempt's outcome, a replay included.
  const started = performance.now();
  const startedAtMs = Date.now();
  const journalCall = (
    outcome: string,
    credential: DispatchedCall["credential"],
    challenge?: string | null,
  ) =>
    journal?.({
      method: req.method,
      host: new URL(url).hostname,
      outcome,
      durationMs: performance.now() - started,
      startedAtMs,
      credential,
      challenge,
    });

  let response: Response;
  try {
    response = await send(first);
  } catch (err) {
    // The SNI host was checked at CONNECT; the guard re-checks the final URL (the connect-login
    // substitution can rewrite it) and the address it resolves to now. Its refusal, a failed
    // resolution included, sends nothing; any other failure may follow a sent request.
    if (err instanceof SsrfBlockedError && err.reason !== "resolution-failed") {
      emit({ kind: "request-refused", url, reason: "target blocked by SSRF policy" });
      return refusedBy("MITM listener: target blocked by SSRF policy", "destination_ip_prohibited");
    }
    if (!(err instanceof SsrfBlockedError)) {
      const timedOut = findCause(err, (e) => e.name === "TimeoutError") !== undefined;
      journalCall(timedOut ? "upstream_timeout" : "upstream_unreachable", null);
    }
    emit({ kind: "upstream-error", url, error: errorClass(err) });
    return new Response("MITM listener: upstream request failed", {
      status: 502,
      ...(err instanceof SsrfBlockedError
        ? { headers: { "Proxy-Status": proxyStatus("dns_error") } }
        : {}),
    });
  }

  // Recovery paths converge here:
  //   - Any 401 on an auth whose credential we INJECTED forces a platform
  //     refresh. For OAuth it rotates the token and we retry once; for a
  //     non-OAuth auth (api_key/basic) the platform `/refresh` has nothing to
  //     refresh after a 401, so it flags the connection needsReconnection and
  //     returns false — no retry. This is what restores "a terminal 401
  //     invalidates the connection" for EVERY auth type (the 401-is-about-our-
  //     credential gate = an `inject` decision; a 403 is left untouched).
  //   - connect.tool re-login (P3): a status the manifest's `reauth_on`
  //     declares (default `[401]`) re-runs the login tool; `setSessionOutputs`
  //     updates the source's deliveryPlans so the rebuilt action injects the
  //     fresh session header.
  const matchedAuthKey = action.matchedAuth?.authKey ?? null;
  const got401 =
    response.status === 401 && !!action.matchedAuth && action.injection.kind === "inject";
  const connectReauth =
    !!action.matchedAuth &&
    matchedAuthKey !== null &&
    credentials.shouldReauth?.(matchedAuthKey, response.status) === true;
  // A connect.tool session auth whose `reauth_on` deliberately EXCLUDES this
  // status (`shouldReauth` false but a re-login handler IS registered): the
  // manifest declared this 401 is NOT a session-death signal. Leave the
  // response untouched — no stale replay, no re-login, no flag. Without this gate
  // the auth would be mistaken for a dead static credential (replayed + flagged)
  // AND re-logged-in regardless, since `refreshOnUnauthorized` runs the handler
  // without re-checking the status.
  const reauthExcluded =
    got401 &&
    !connectReauth &&
    matchedAuthKey !== null &&
    credentials.hasReloginHandler?.(matchedAuthKey) === true;
  let retried = false;
  let lastAction = action;

  // Rebuild the action from the source's CURRENT state (fresh after a refresh /
  // re-login, identical for a same-credential replay) and re-issue the request
  // once. Returns the new response, or null if the rebuild was refused or the retry threw.
  const refetch = async (): Promise<Response | null> => {
    const rebuilt = buildAction();
    if ("refusal" in rebuilt) return null;
    const a = rebuilt.action;
    lastAction = a;
    const outbound = buildOutbound(headersForOutbound, authority, a);
    if ("invalid" in outbound) {
      emit({ kind: "request-refused", url, reason: outbound.invalid });
      return null;
    }
    try {
      return await send(outbound);
    } catch (err) {
      emit({ kind: "upstream-error", url, error: `retry: ${errorClass(err)}` });
      return null;
    }
  };

  // A 401 on our injected credential (or a connect.tool re-login trigger):
  // force a platform refresh — rotates the token for oauth, flags the
  // connection needsReconnection for a non-oauth auth (nothing to refresh after
  // a 401). A successful refresh / re-login replays the request once.
  if (
    (got401 || connectReauth) &&
    !reauthExcluded &&
    matchedAuthKey !== null &&
    credentials.refreshOnUnauthorized
  ) {
    const refreshed = await credentials
      .refreshOnUnauthorized(matchedAuthKey, action.credentialRevision)
      .catch(() => false);
    if (refreshed) {
      const replay = await refetch();
      if (replay) {
        await response.body?.cancel().catch(() => {});
        response = replay;
        retried = true;
      }
    }
  }

  const credentialInjected = lastAction.injection.kind === "inject";
  journalCall(
    String(response.status),
    credentialInjected ? { revision: lastAction.credentialRevision } : null,
    response.headers.get("www-authenticate"),
  );
  emit({
    kind: "request-forwarded",
    url,
    method: req.method,
    status: response.status,
    authKey: lastAction.matchedAuth?.authKey ?? null,
    retried,
    credentialInjected,
  });
  return passthroughResponse(response);
}

/** A request refused by the egress policy, marked so a client tells it from an upstream 403. */
function refusedBy(body: string, error: ProxyRefusal): Response {
  return new Response(body, { status: 403, headers: { "Proxy-Status": proxyStatus(error) } });
}

const LOGIN_INPUT_NOT_CARRIED =
  "login input contains a character this request cannot carry where it is placed";

interface BoundRefusal {
  reason: string;
  body: string;
}

const HOST_OPEN: BoundRefusal = {
  reason: "credential not host-bounded",
  body: "MITM listener: credential allowlist leaves the host open",
};
/** `credentialUrlPolicy`'s rule; the body names `shownUrl`'s host, never a substituted one. */
function credentialBoundRefusal(
  url: string,
  uris: readonly string[],
  shownUrl: string,
): BoundRefusal | null {
  if (uris.some(isHostUnboundedUriPattern)) return HOST_OPEN;
  if (credentialStaysWithinBound(url, uris)) return null;
  return {
    reason: "credential target beyond its wildcard's registrable domain",
    body: `MITM listener: ${beyondBoundReason(new URL(shownUrl).hostname)}`,
  };
}

/** An error's class and code, never its message (a transport message may quote the URL). */
function errorClass(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : typeof err;
  return typeof code === "string" ? `${name} (${code})` : name;
}

function passthroughResponse(response: Response): Response {
  // Strip transfer-encoding / content-encoding which Bun's fetch
  // already handled and which would confuse the inner client.
  const headers = new Headers();
  response.headers.forEach((v, k) => {
    const lower = k.toLowerCase();
    if (lower === "transfer-encoding" || lower === "content-encoding" || lower === "content-length")
      return;
    // Set-Cookie is handled below to preserve multiplicity — Headers.forEach
    // folds repeated Set-Cookie into one comma-joined value, and `.set` would
    // overwrite. A cookie-session login (e.g. a connect.tool tool building its
    // own jar across the redirect chain) needs each Set-Cookie intact, and
    // expiry dates inside them contain commas — folding is lossy/ambiguous.
    if (lower === "set-cookie") return;
    headers.set(k, v);
  });
  const getSetCookie = (response.headers as { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof getSetCookie === "function" ? getSetCookie.call(response.headers) : [];
  for (const cookie of setCookies) headers.append("set-cookie", cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ─────────────────────────────────────────────
// CONNECT preamble parsing
// ─────────────────────────────────────────────

function parseHostPort(target: string): { host: string; port: number } | null {
  if (!target) return null;
  if (target.startsWith("[")) {
    const closeBracket = target.indexOf("]");
    if (closeBracket === -1) return null;
    const host = target.slice(1, closeBracket);
    const rest = target.slice(closeBracket + 1);
    const port = rest.startsWith(":") ? Number.parseInt(rest.slice(1), 10) : 443;
    if (!Number.isFinite(port)) return null;
    return { host, port };
  }
  const colon = target.lastIndexOf(":");
  if (colon === -1) return { host: target, port: 443 };
  const host = target.slice(0, colon);
  const port = Number.parseInt(target.slice(colon + 1), 10);
  if (!host || !Number.isFinite(port)) return null;
  return { host, port };
}

/** `host`, or `host:port` off 443 — the form a URL and a `Host` header carry. */
function upstreamAuthority(host: string, port: number): string {
  return port === 443 ? host : `${host}:${port}`;
}

// ─────────────────────────────────────────────
// Header plumbing
// ─────────────────────────────────────────────

interface Outbound {
  headers: Headers;
  queryCredential: QueryCredential | undefined;
}

/** `invalid`: why the credential cannot be written where the plan puts it; nothing may be sent. */
function buildOutbound(
  incoming: Headers,
  authority: string,
  { strippedHeaderNames, injection }: MitmAction,
): Outbound | { invalid: string } {
  const stripLower = new Set(strippedHeaderNames.map((s) => s.toLowerCase()));
  const out = new Headers();
  incoming.forEach((v, k) => {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) return;
    if (stripLower.has(lower)) return;
    if (lower === "host") return; // re-added below
    if (lower === "content-length") return; // fetch sets from body
    out.set(k, v);
  });
  out.set("Host", authority);
  try {
    if (injection.kind === "inject" && injection.in === "header") {
      // `Headers` refuses it in a TypeError quoting the value.
      assertHttpFieldValue(injection.name, injection.value);
      out.set(injection.name, injection.value);
    }
    return { headers: out, queryCredential: injectedQueryCredential(injection) };
  } catch (err) {
    if (!(err instanceof UnsendableValueError)) throw err;
    return {
      invalid:
        err instanceof UnencodableParameterError
          ? "credential cannot be percent-encoded"
          : "credential is not a valid header value",
    };
  }
}

// SPDX-License-Identifier: Apache-2.0

/**
 * Sidecar-local constants, env readers, bounded body reads, and the peer / SSRF helpers its
 * runner listeners share.
 */

export { isBlockedHost, resolveAndCheckHost } from "@appstrate/core/ssrf";
export type { HostResolver } from "@appstrate/core/ssrf";

// Imported (not just re-exported) because `readPositiveByteEnv` below defaults
// its `ceiling` parameter to it. See the re-export note further down.
import { ABSOLUTE_BODY_CEILING, API_CALL_TIMEOUT_MS } from "@appstrate/afps-runtime/resolvers";
import type { EgressPolicy } from "@appstrate/afps-shared/authorized-uris";
import { isLoopbackHost } from "@appstrate/afps-shared/ssrf";
import { isIPv6, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
// Maximum buffered transport payload. The smaller resolver limit applies only to model-inline responses.
export { MCP_RESOURCE_MAX_BYTES as ABSOLUTE_MAX_RESPONSE_SIZE } from "@appstrate/core/mcp-result";
/** Every sidecar outbound call (forward proxy, MITM, egress listeners) shares the platform's outbound deadline. */
export { API_CALL_TIMEOUT_MS };

// Absolute hard-cap for any body-size env override, single-sourced from
// `@appstrate/afps-runtime/resolvers`: two copies of `100 * 1024 * 1024` that
// agree only by coincidence are a coin-flip waiting to diverge.
export { ABSOLUTE_BODY_CEILING };

/**
 * Resolve a positive integer from an env var, falling back to
 * `defaultValue` when unset/empty. Throws on malformed values so
 * misconfiguration fails loud at sidecar boot rather than silently
 * masking the problem at runtime.
 *
 * Options:
 *   - `unit`    — label used in the error message (e.g. `"bytes"`, `"tokens"`).
 *                 Omit for a unit-agnostic message.
 *   - `ceiling` — hard upper bound; exceeding it throws with a message
 *                 that references the ceiling value and notes that
 *                 raising it requires code changes.
 */
export function readPositiveIntEnv(
  name: string,
  defaultValue: number,
  opts: { unit?: string; ceiling?: number } = {},
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const parsed = Number(raw);
  const unitSuffix = opts.unit ? ` (${opts.unit})` : "";
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer${unitSuffix}, got ${JSON.stringify(raw)}.`);
  }
  if (opts.ceiling !== undefined && parsed > opts.ceiling) {
    throw new Error(
      `${name}=${parsed} exceeds the absolute ceiling of ${opts.ceiling}${unitSuffix}. ` +
        `Caps above this require code changes (memory pressure on the sidecar).`,
    );
  }
  return parsed;
}

/**
 * Resolve a positive-integer byte cap from an env var, falling back to
 * `defaultValue` when unset/empty. Throws on malformed values or values
 * above {@link ABSOLUTE_BODY_CEILING} so misconfiguration fails loud at
 * sidecar boot rather than silently masking the problem at runtime.
 *
 * Thin wrapper over {@link readPositiveIntEnv} that pins
 * `unit: "bytes"` and a default ceiling of
 * {@link ABSOLUTE_BODY_CEILING} so call sites in this module don't
 * repeat the contract.
 */
export function readPositiveByteEnv(
  name: string,
  defaultValue: number,
  ceiling = ABSOLUTE_BODY_CEILING,
): number {
  return readPositiveIntEnv(name, defaultValue, { unit: "bytes", ceiling });
}

/**
 * Hard cap on the JSON-RPC envelope a single `/mcp` request may carry.
 * The SDK's `WebStandardStreamableHTTPServerTransport.handlePostRequest`
 * calls `await req.json()` unconditionally, so without this guard a
 * misbehaving caller from inside the run network could OOM the sidecar
 * with a multi-GB envelope. Configurable via
 * `SIDECAR_MAX_MCP_ENVELOPE_BYTES`. Default 16 MB.
 */
export const MAX_MCP_ENVELOPE_SIZE = readPositiveByteEnv(
  "SIDECAR_MAX_MCP_ENVELOPE_BYTES",
  16 * 1024 * 1024,
);

// The shared outbound HTTP resolver owns STREAMING_THRESHOLD and MAX_STREAMED_BODY_SIZE.

/**
 * Concatenate read chunks into one buffer, dropping each source
 * reference as it is copied.
 *
 * The naive `for (const c of chunks) merged.set(c, …)` keeps the whole
 * `chunks` array reachable for the entire copy, so peak residency is
 * 2× the body. Releasing each chunk right after it is copied makes the
 * already-copied prefix collectable, so the peak trends towards 1×.
 * `chunks` is consumed (emptied) — callers must not reuse it.
 */
export function concatAndRelease(chunks: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const merged = new Uint8Array(total);
  let offset = 0;
  // Reverse once so `pop()` yields the chunks in their original order while
  // shrinking the array — O(1) per chunk, and the reference is gone immediately.
  chunks.reverse();
  for (let chunk = chunks.pop(); chunk !== undefined; chunk = chunks.pop()) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Stream-read a Request body into a Uint8Array, refusing the read if
 * the cumulative size crosses `maxBytes`. Returns `"exceeded"` if the
 * cap was hit, the bytes otherwise. We never materialise an
 * over-budget body — the read is cancelled the moment the limit is
 * crossed.
 *
 * Used by the `/mcp` envelope cap and upstream reads (`mcp.ts`) and by the MITM listener.
 */
export async function readRequestBodyBounded(
  req: Pick<Request, "body">,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | "exceeded"> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel();
        return "exceeded";
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return concatAndRelease(chunks, total);
}

export type { SidecarConfig } from "@appstrate/core/sidecar-types";

/** Deadline for an egress listener's pre-splice phase; the relay's idle timeout governs after. */
export const PREAMBLE_TIMEOUT_MS = 10_000;

/** One end of a TCP connection, IPv4-mapped addresses unwrapped. */
export interface Endpoint {
  address: string;
  port: number;
}

/** Who connected to a listener (its address and source port), and the listener end it reached. */
export interface Peer extends Endpoint {
  listener: Endpoint;
}

export type PeerCheck = (peer: Peer) => Promise<boolean>;

/** TCP-level half of the egress policy — all a blind tunnel can check. */
export type AuthorityPolicy = Pick<EgressPolicy, "allowsAuthority"> & {
  skipsSsrfFloor(host: string, port: number): boolean;
  /** The floor an exempt target still gets. */
  isSelf(host: string): boolean;
};

export type RunnerEgressPolicy = EgressPolicy & AuthorityPolicy;

/** The WHATWG form of a host, unbracketed (`::FFFF:a.b.c.d` → `::ffff:xxxx:xxxx`). */
function canonicalHost(host: string): string | null {
  const bare = host.replace(/^\[|\]$/g, "");
  try {
    const { hostname } = new URL(`http://${isIPv6(bare) ? `[${bare}]` : bare}/`);
    return hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return null;
  }
}

/** This process's interface addresses, read at each check: a run's network attaches after boot. */
export function ownAddresses(): ReadonlySet<string> {
  const own = new Set<string>();
  for (const infos of Object.values(networkInterfaces())) {
    for (const { address, family } of infos ?? []) {
      for (const form of family === "IPv4" ? [address, `::ffff:${address}`] : [address]) {
        const canonical = canonicalHost(form);
        if (canonical) own.add(canonical);
      }
    }
  }
  return own;
}

/** Loopback or one of `addresses`: dialled from the sidecar, either reaches its own listeners. */
export function isSelfHost(host: string, addresses: () => ReadonlySet<string>): boolean {
  const canonical = canonicalHost(host);
  return isLoopbackHost(host) || canonical === null || addresses().has(canonical);
}

/**
 * The SSRF predicate a runner listener applies to `host:port`, names and resolved addresses alike.
 * An exempt target is still never the sidecar itself: its control port and its listeners are there.
 */
export function ssrfFloorFor(
  policy: AuthorityPolicy,
  host: string,
  port: number,
  isBlockedHostFn: (host: string) => boolean,
): (host: string) => boolean {
  if (!policy.skipsSsrfFloor(host, port)) return isBlockedHostFn;
  return policy.isSelf;
}

/** `address` with an IPv4-mapped `::ffff:a.b.c.d` unwrapped. */
function unwrapIpv4Mapped(address: string | undefined): string | undefined {
  if (!address) return undefined;
  return /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1] ?? address;
}

/** The socket's peer IP (IPv4-mapped unwrapped), or undefined once detached. */
export function peerAddress(socket: Socket): string | undefined {
  return unwrapIpv4Mapped(socket.remoteAddress);
}

/** The socket's {@link Peer}, or undefined once detached (any of the four ends unknown). */
export function socketPeer(socket: Socket): Peer | undefined {
  const address = peerAddress(socket);
  const port = socket.remotePort;
  const listenerAddress = unwrapIpv4Mapped(socket.localAddress);
  const listenerPort = socket.localPort;
  if (
    address === undefined ||
    port === undefined ||
    listenerAddress === undefined ||
    listenerPort === undefined
  ) {
    return undefined;
  }
  return { address, port, listener: { address: listenerAddress, port: listenerPort } };
}

/** Resolve the peer gate for `socket`; an unknown peer or a failing check refuses. */
export async function peerAdmitted(socket: Socket, isPeerAllowed: PeerCheck): Promise<boolean> {
  const peer = socketPeer(socket);
  return peer !== undefined && (await isPeerAllowed(peer).catch(() => false));
}

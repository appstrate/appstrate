// SPDX-License-Identifier: Apache-2.0

/**
 * The platform side of the control relay: a loopback listener of the
 * platform process that carries a request for one sandbox's control port to
 * the daemon's relay route, adding the daemon bearer on the way.
 *
 * Why it exists: a sandbox's `controlUrl` is a plain HTTP base URL its
 * consumers call with the sidecar token only. The daemon wants its own
 * bearer on every request and may listen on a Unix socket, which no URL
 * names. So the control URL points here —
 * `http://127.0.0.1:<port>/<instance key>/sandboxes/<id>` — and this hop
 * supplies both.
 *
 * It listens on loopback only, and answers only under its own instance key
 * (random per start) and only for the sandboxes this platform process
 * started and has not stopped (`liveSignal`): a control URL minted by an earlier
 * forwarder — a previous process, or this one before a restart of the
 * backend — is a 404 here even when the port is the same, and every other id
 * is a 404 without a daemon round trip. The key is an instance tag, not a
 * credential: what authorizes a sidecar call is the sidecar token the caller
 * sends. What it forwards and refuses is the relay's (`runner/relay.ts`);
 * the daemon bearer is added on the daemon hop only and appears in no
 * response, error body or log line. Stopping a sandbox aborts its signal,
 * which cuts every stream this hop holds open to it.
 */

import { getErrorMessage } from "@appstrate/core/errors";
import { SANDBOX_ID_RE } from "@appstrate/core/platform-types";
import { logger } from "../../lib/logger.ts";
import { sandboxControlPrefix } from "./runner/protocol.ts";
import { controlSubpath, relay, relayRefusal, type RelayFetch } from "./runner/relay.ts";

/** How the forwarder reaches the daemon. */
export interface DaemonTarget {
  /** `http(s)://host:port`, or a placeholder authority when `unix` is set. */
  origin: string;
  /**
   * The daemon bearer, as the platform's runner env read it once at its
   * first use: a rotated token takes effect at the next platform start.
   */
  token: string;
  /** The daemon's Unix socket, when it listens on one. */
  unix?: string;
}

interface ControlForwarderDeps {
  daemon: DaemonTarget;
  /**
   * The signal of a live sandbox this platform process started — aborted
   * when it stops — or `null` for any other id.
   */
  liveSignal: (id: string) => AbortSignal | null;
  /** The daemon hop's fetch. Tests inject one; production is the global `fetch`. */
  fetchFn?: RelayFetch;
  /** This forwarder's instance key; a fresh random one when absent. */
  instanceKey?: string;
  /** Where a failure to reach the daemon is reported; the platform logger when absent. */
  warn?: (message: string, data: Record<string, unknown>) => void;
}

/** A fresh instance key: 128 random bits, URL-safe. */
function newInstanceKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
}

/** The forwarder's request handler — pure over its deps, so tests drive it with `Request`s. */
export function createControlForwarderHandler(
  deps: ControlForwarderDeps & { instanceKey: string },
): (request: Request) => Promise<Response> {
  const sandboxPrefix = `/${deps.instanceKey}/sandboxes/`;
  const warn = deps.warn ?? ((message, data) => logger.warn(message, data));
  return async (request) => {
    const refusal = relayRefusal(request);
    if (refusal) return refusal;
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith(sandboxPrefix)) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    const id = pathname.slice(sandboxPrefix.length).split("/", 1)[0] ?? "";
    if (!SANDBOX_ID_RE.test(id)) {
      return Response.json({ error: "invalid sandbox id" }, { status: 400 });
    }
    const subpath = controlSubpath(pathname, `${sandboxPrefix}${id}`);
    if (subpath === null) return Response.json({ error: "path is not relayed" }, { status: 400 });
    const signal = deps.liveSignal(id);
    if (!signal) {
      return Response.json({ error: `no running sandbox ${id}` }, { status: 404 });
    }
    return relay(
      request,
      subpath,
      {
        origin: deps.daemon.origin,
        pathPrefix: sandboxControlPrefix(id),
        headers: { authorization: `Bearer ${deps.daemon.token}` },
        ...(deps.daemon.unix ? { unix: deps.daemon.unix } : {}),
        signal,
      },
      deps.fetchFn,
      (message) =>
        warn("Sandbox control relay could not reach appstrate-runner", {
          sandboxId: id,
          error: message,
        }),
    );
  };
}

/** A started forwarder: its base URL and its stop. */
export interface ControlForwarder {
  /** `http://127.0.0.1:<port>/<instance key>` — a sandbox's control URL is this plus `/sandboxes/<id>`. */
  base: string;
  stop(): Promise<void>;
}

/** Bind the forwarder on an ephemeral loopback port. */
export function startControlForwarder(deps: ControlForwarderDeps): ControlForwarder {
  const instanceKey = deps.instanceKey ?? newInstanceKey();
  const handler = createControlForwarderHandler({ ...deps, instanceKey });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A tool call or a stream may stay quiet longer than Bun's 10 s default.
    idleTimeout: 0,
    fetch: handler,
    error(err) {
      logger.error("Sandbox control forwarder failed", { error: getErrorMessage(err) });
      return Response.json({ error: "control forwarder failed" }, { status: 500 });
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}/${instanceKey}`,
    stop: () => server.stop(true),
  };
}

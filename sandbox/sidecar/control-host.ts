// SPDX-License-Identifier: Apache-2.0

/**
 * Which `Host` the sidecar's control port answers (the DNS-rebinding defence: a page in a browser
 * on the host that rebinds its own domain to the sidecar's address still sends that domain as
 * `Host`, and is refused).
 *
 * Accepted, with any port:
 *   - an IP literal: the platform on the host (`127.0.0.1:<published port>`), the Firecracker relay
 *     (`<guest ip>:8080`). A rebinding page can never send one: its `Host` is its domain;
 *   - `localhost` (a caller in the sidecar's own network namespace) and `sidecar` (the alias of
 *     the run network);
 *   - the sidecar's own container name, {@link sidecarContainerName} of its `RUN_ID`: how a platform
 *     running in a container reaches it. Without a `RUN_ID` that name is not known, and refused.
 */

import { isIP } from "node:net";
import { sidecarContainerName } from "@appstrate/core/sidecar-types";

const FIXED_NAMES = new Set(["localhost", "sidecar"]);

/** The hostname of a `Host` value (`name`, `name:port`, `[v6]`, `[v6]:port`), lowercased. */
export function hostnameOf(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end === -1 ? value : value.slice(1, end);
  }
  const colon = value.lastIndexOf(":");
  return colon === -1 ? value : value.slice(0, colon);
}

/** Whether the control port answers `hostname` (no port, as {@link hostnameOf} gives it). */
export function isControlHostAllowed(hostname: string, runId: string | undefined): boolean {
  if (isIP(hostname) !== 0) return true;
  if (FIXED_NAMES.has(hostname)) return true;
  return runId !== undefined && hostname === sidecarContainerName(runId).toLowerCase();
}

// SPDX-License-Identifier: Apache-2.0

/**
 * The integration runner's egress floor, mirrored where a connection is
 * created, so a connection is not stored against an address every run would
 * then fail on.
 *
 * A runner gets raw TCP, and its listener applies `isBlockedHost` to a host
 * rendered from a connection value with no exemption: `EGRESS_ALLOW_INTERNAL_HOSTS`
 * exempts only a host the manifest names literally (`compileRunnerEgressPolicy`
 * in `sandbox/sidecar/ssrf.ts`). So the same predicate, with no exemption,
 * refuses here exactly the literals the runner refuses. A NAME is not resolved:
 * the platform opens no socket to it, and the runner's listener judges the
 * address it resolves to at the first call.
 */

import { isBlockedHost } from "@appstrate/core/ssrf";
import { toCredentialStringMap } from "@appstrate/connect/integration-credentials";
import { invalidRequest } from "../../lib/errors.ts";

/** Refuse `host` when the runner's floor refuses it; `param` names the field it came from. */
export function assertRunnerCanReach(host: string, param?: string): void {
  if (isBlockedHost(host)) {
    throw invalidRequest(
      "runs cannot reach this host: it is a private, loopback or link-local address, " +
        "which the integration runner's egress refuses for a host entered on the connection",
      param,
    );
  }
}

/**
 * `${packageId} ${authKey}` → the credential field naming the host the runner
 * dials. Only the auth's own field: a host the runner reaches THROUGH that one
 * (a database behind an SSH server) is the server's to reach, and never listed.
 * `@appstrate/ssh` is absent: its provisioner refuses its host itself.
 */
const DIALED_HOST_FIELD: ReadonlyMap<string, string> = new Map([
  ["@appstrate/sql direct", "host"],
  // The SSH server's host, never the database's, which the runner reaches through it.
  ["@appstrate/sql tunnel", "ssh_host"],
]);

/**
 * Refuse credentials whose dialed host the runner's floor refuses; other auths pass untouched.
 * The host is judged as `authorized_uris` renders it, from the stored projection: a JSON number
 * the schema coerced (`167772161`) renders as its digits, an address the runner reads as IPv4.
 */
export function assertRunnerReachesConnection(
  packageId: string,
  authKey: string,
  credentials: Record<string, unknown>,
): void {
  const field = DIALED_HOST_FIELD.get(`${packageId} ${authKey}`);
  if (!field) return;
  const host = toCredentialStringMap(credentials)[field];
  // Its absence is `credentials.schema`'s to refuse.
  if (host !== undefined) assertRunnerCanReach(host, `credentials.${field}`);
}

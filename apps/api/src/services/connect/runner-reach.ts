// SPDX-License-Identifier: Apache-2.0

/**
 * The integration runner's egress floor, mirrored where a connection is created, so a connection
 * is not stored against an address every run would then fail on.
 *
 * A local runner gets raw TCP, and the sidecar applies `isBlockedHost` to a host rendered from a
 * connection value: `EGRESS_ALLOW_INTERNAL_HOSTS` exempts only a host and port the manifest names
 * literally (`compileRunnerEgressPolicy` in `sandbox/sidecar/ssrf.ts`). So a host
 * the manifest names is not judged here, and one the user entered is, by the same predicate. A
 * NAME is not resolved: the platform opens no socket to it, and the sidecar judges the address it
 * resolves to at the first call.
 */

import { renderAuthorizedUris } from "@appstrate/afps-shared/authorized-uris";
import { TEMPLATE_REF } from "@appstrate/afps-shared/credential-template";
import { isBlockedHost } from "@appstrate/afps-shared/ssrf";
import { getIntegrationSourceKind, type IntegrationManifest } from "@appstrate/core/integration";
import type { ValidationFieldError } from "@appstrate/core/api-errors";
import { validationFailed } from "../../lib/errors.ts";

/** The host of `scheme://host…`, bracketed when IPv6, as written: `127.1` stays `127.1`. */
const URI_HOST = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]*\]|[^:/]*)/i;

/**
 * Refuse a connection of a local integration when a host its `authorized_uris` take from the
 * connection is one the runner's floor refuses. The host is judged as the entry renders it.
 * Never echoes the value.
 */
export function assertRunnerReachesConnection(
  manifest: IntegrationManifest,
  authorizedUris: readonly string[],
  fields: Readonly<Record<string, string>>,
  variables: Readonly<Record<string, string>> = {},
): void {
  if (getIntegrationSourceKind(manifest) !== "local") return;
  const refused = new Map<string, ValidationFieldError>();
  for (const pattern of authorizedUris) {
    // An entry that is a URL template (`{$credential.url}/**`) has no literal scheme.
    const [ref] = (URI_HOST.exec(pattern)?.[1] ?? pattern).matchAll(TEMPLATE_REF);
    const [uri] = renderAuthorizedUris([pattern], fields, variables);
    const host = uri && URI_HOST.exec(uri)?.[1];
    if (!ref || !host || !isBlockedHost(host)) continue;
    const field = ref[1] ? `credentials.${ref[1]}` : `variables.${ref[2]}`;
    refused.set(field, {
      field,
      code: ref[1] ? "unrenderable_authorized_uri" : "unrenderable_variable",
      title: "Invalid Connection Field",
      message:
        "runs cannot reach this host: it is a private, loopback or link-local address, " +
        "which the integration runner's egress refuses for a host entered on the connection",
    });
  }
  if (refused.size > 0) throw validationFailed([...refused.values()]);
}

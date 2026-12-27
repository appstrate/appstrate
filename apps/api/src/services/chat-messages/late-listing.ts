// SPDX-License-Identifier: Apache-2.0

/** The first listing of a remote server a message ended before hearing from. */

import {
  REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
  type IntegrationSpawnSpec,
} from "@appstrate/core/sidecar-types";
import { listRemoteTools } from "../credential-proxy/remote-tools.ts";
import { requireRunActor } from "../integration-credentials-resolver.ts";
import { readIntegrationManifestForRun } from "../integration-service.ts";
import { RUN_LOOP_AUTH_METHOD } from "../run-loop/tool-sources/api-source.ts";
import type { RunToolHost } from "../run-loop/tool-sources/index.ts";

/**
 * Lists the server of `spec`, which the message `host` ended before hearing from, and records it
 * for the next one: on the account and the version that message had, within the deadline its own
 * listing had. Nobody waits for it; a server that does not answer leaves the listing's log line.
 */
export async function listForNextMessage(
  host: RunToolHost,
  { integrationId, connection, manifest: { server } }: IntegrationSpawnSpec,
): Promise<void> {
  try {
    const version = host.resolvedIntegrationVersions?.[integrationId];
    const read = await readIntegrationManifestForRun(integrationId, version ?? null);
    if (!read.ok || !server?.url) return;
    await listRemoteTools({
      scope: { orgId: host.orgId, spaceId: host.spaceId },
      actor: requireRunActor(integrationId, host.actor),
      reach: "usable",
      integrationId,
      manifest: read.manifest,
      ...(version ? { version } : {}),
      resolved: {
        connectionId: connection?.id ?? null,
        url: server.url,
        // Words a refusal alone, which nobody reads here.
        access: { kind: connection ? "connection" : "unauthenticated" },
      },
      caller: {
        apiKeyId: null,
        authMethod: RUN_LOOP_AUTH_METHOD,
        requestId: null,
        runId: host.id,
        chatSessionId: host.messageSessionId,
      },
      timeoutMs: REMOTE_INTEGRATION_CONNECT_DEADLINE_MS,
      signal: AbortSignal.timeout(REMOTE_INTEGRATION_CONNECT_DEADLINE_MS),
      connectOffers: null,
    });
  } catch {
    // Refused or gone since: the next message says why.
  }
}

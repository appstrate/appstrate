// SPDX-License-Identifier: Apache-2.0

/** The tools of a remote server its person's assistant proposes before anyone listed them. */

import { ApiError, invalidRequest } from "../../lib/errors.ts";
import type { AddableFacts } from "../addable-integrations.ts";
import { listingDeadline, listRemoteTools } from "../credential-proxy/remote-tools.ts";
import { RUN_LOOP_AUTH_METHOD } from "../run-loop/tool-sources/api-source.ts";
import type { Assistant } from "./assistant.ts";

/**
 * Lists the server of `integration` through `connectionId`, for the proposal run `runId` makes, and
 * records it as every listing is, whether or not the integration is on in the person's space.
 * Returns how many of its tools wait for the organization's approval.
 */
export async function listToolsToPropose(
  { scope, userId }: Assistant,
  { integration_package_id: id, manifest, active }: AddableFacts,
  connectionId: string | undefined,
  runId: string,
): Promise<number> {
  const unlisted = (why: string) =>
    invalidRequest(`The tools of '${id}' could not be listed: ${why}`, "id");
  const catalog = await listRemoteTools({
    scope,
    actor: { type: "user", id: userId },
    reach: "usable",
    integrationId: id,
    manifest,
    ...(connectionId ? { connectionId } : {}),
    caller: {
      apiKeyId: null,
      authMethod: RUN_LOOP_AUTH_METHOD,
      requestId: null,
      runId,
      chatSessionId: null,
    },
    signal: listingDeadline(false),
    connectOffers: null,
    // The plan reads what is recorded: a listing in memory alone would not do.
    fresh: true,
    beforeActivation: !active,
  }).catch((err: unknown) => {
    // A server's fault is no fault of the platform: the model is told.
    throw err instanceof ApiError && err.status >= 500 ? unlisted(err.message) : err;
  });
  if (!catalog.listed) {
    throw unlisted(
      `its server did not answer (${catalog.listingFailure ?? "error"}). Try again later`,
    );
  }
  return catalog.pendingApproval;
}

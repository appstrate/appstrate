// SPDX-License-Identifier: Apache-2.0

/**
 * How a loop this process hosts sends the model requests of a subscription: a run's
 * (`run-launcher/in-process.ts`) and a chat message's (`chat-messages/model.ts`).
 */

import { parseBearer } from "@appstrate/core/bearer";
import type { SubscriptionModelRequests } from "@appstrate/core/chat-contract";
import { isDeadOAuthCredentialStatus } from "@appstrate/core/sidecar-types";
import { tokenRequestAuth } from "@appstrate/runner-pi";
import { ApiError } from "../../lib/errors.ts";
import { LLM_FIRST_RESPONSE_TIMEOUT_MS, LLM_STREAM_IDLE_TIMEOUT_MS } from "../llm-proxy/helpers.ts";
import { inProcessRunTransport } from "../run-launcher/run-transport.ts";
import { isStoredModelSecret, type OAuthToken } from "./credentials.ts";
import { liftQuotaSetAside, observeRefusal, type ModelConnectionRef } from "./quota-set-aside.ts";

/**
 * A token the loop can never have is dead: its credential is (410), the door that reads it
 * refuses the loop (its pin, organization or payer: 403), or the credential is gone or not an
 * OAuth one (404). Any other failure (502, 503) only fails the request.
 */
function isDead(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (isDeadOAuthCredentialStatus(error.status) || error.status === 403 || error.status === 404)
  );
}

/**
 * The requests of one loop to `modelId` (the provider's own id), over the door its token is read
 * and refreshed through.
 */
export function subscriptionModelRequests(
  connection: ModelConnectionRef,
  modelId: string,
  door: {
    read(): Promise<OAuthToken>;
    refresh(): Promise<OAuthToken>;
    /** Told of a dead credential, whichever request met it. */
    onDead?(error: unknown): void;
  },
): SubscriptionModelRequests {
  const { provider } = inProcessRunTransport();
  return {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await provider(input, init);
      if (response.ok) {
        // An exhausted subscription is refused by its status, before any stream: none is read.
        void liftQuotaSetAside(connection, modelId);
        return response;
      }
      const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
      // The loop may still hold its token for a while after a reconnection.
      const isCurrent = async () => {
        const token = parseBearer(new Headers(headers).get("authorization"));
        const { orgId, credentialId } = connection;
        return token !== null && (await isStoredModelSecret(orgId, credentialId, token));
      };
      await observeRefusal({ ...connection, modelId, isCurrent }, response);
      return response;
    }) as typeof fetch,
    auth: tokenRequestAuth({ ...door, isDead }),
    // The operator's bounds of this process's model streams (`LLM_PROXY_*_TIMEOUT_MS`), the
    // llm-proxy's own.
    bounds: {
      firstResponseMs: LLM_FIRST_RESPONSE_TIMEOUT_MS,
      idleMs: LLM_STREAM_IDLE_TIMEOUT_MS,
    },
  };
}

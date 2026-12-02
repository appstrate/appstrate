// SPDX-License-Identifier: Apache-2.0

import type { paths } from "../api/client";

type CreateBody =
  paths["/api/connection-requests"]["post"]["requestBody"]["content"]["application/json"];

/** What the request form holds when it is submitted. */
export interface ConnectionRequestDraft {
  packageId: string;
  authKey: string;
  scopeSetId: string;
  recipientIds: readonly string[];
  message: string;
}

export const CONNECTION_REQUEST_MESSAGE_MAX = 500;
export const CONNECTION_REQUEST_RECIPIENTS_MAX = 50;

/** POST body: the message is trimmed, and left out when empty. */
export function connectionRequestBody(draft: ConnectionRequestDraft): CreateBody {
  const message = draft.message.trim();
  return {
    integration_package_id: draft.packageId,
    auth_key: draft.authKey,
    scope_set_id: draft.scopeSetId,
    recipient_user_ids: [...draft.recipientIds],
    ...(message ? { message } : {}),
  };
}

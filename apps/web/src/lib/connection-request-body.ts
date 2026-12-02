// SPDX-License-Identifier: Apache-2.0

import type { paths } from "../api/client";
import { refusalMessage, validationFieldErrors } from "./mutation-error";

type CreateBody =
  paths["/api/connection-requests"]["post"]["requestBody"]["content"]["application/json"];

export interface ConnectionRequestValues {
  authKey: string;
  scopeSetId: string;
  recipientIds: string[];
  message: string;
}

export const CONNECTION_REQUEST_MESSAGE_MAX = 500;
export const CONNECTION_REQUEST_RECIPIENTS_MAX = 50;

/** POST body: the message is trimmed, and left out when empty. */
export function connectionRequestBody(
  packageId: string,
  values: ConnectionRequestValues,
): CreateBody {
  const message = values.message.trim();
  return {
    integration_package_id: packageId,
    auth_key: values.authKey,
    scope_set_id: values.scopeSetId,
    recipient_user_ids: values.recipientIds,
    ...(message ? { message } : {}),
  };
}

/** The server's refusal of the recipients, worded: `recipient_cannot_connect` on the `recipient_user_ids` field of a `validation_failed`. */
export function recipientRefusal(err: unknown): string | undefined {
  const item = validationFieldErrors(err).find(
    (entry) => entry.field === "recipient_user_ids" && entry.code === "recipient_cannot_connect",
  );
  return item ? (refusalMessage(item) ?? undefined) : undefined;
}

// SPDX-License-Identifier: Apache-2.0

import { refusalMessage, validationFieldErrors } from "./mutation-error";

/**
 * The refusal of the request's recipients, worded, when the failure is one: the server sends
 * `recipient_cannot_connect` on the `recipient_user_ids` field of a `validation_failed`, never
 * as the failure's own code. `undefined` for any other failure, which is the toast's.
 */
export function recipientRefusal(err: unknown): string | undefined {
  const item = validationFieldErrors(err).find(
    (entry) => entry.field === "recipient_user_ids" && entry.code === "recipient_cannot_connect",
  );
  return item ? (refusalMessage(item) ?? undefined) : undefined;
}

// SPDX-License-Identifier: Apache-2.0

import { asRecordOrNull } from "@appstrate/core/safe-json";
import { readErrorReply } from "./error-reply.ts";

/** Whether a reply refuses the API key itself: a 401, or Google's 400 naming `API_KEY_INVALID`. */
export async function refusesApiKey(response: Response): Promise<boolean> {
  if (response.status !== 400) return response.status === 401;
  const body = asRecordOrNull(await readErrorReply(response));
  const details = asRecordOrNull(body?.error)?.details;
  return (
    Array.isArray(details) &&
    details.some((detail) => asRecordOrNull(detail)?.reason === "API_KEY_INVALID")
  );
}

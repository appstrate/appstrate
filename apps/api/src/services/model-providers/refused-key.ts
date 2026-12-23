// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a provider's reply refuses the API key itself: a 401, or Google's 400
 * whose error details name `API_KEY_INVALID`. Any other 400 is about the request.
 */

import { asRecordOrNull } from "@appstrate/core/safe-json";

/** Google's error is a few hundred bytes; a longer body is not one. */
const MAX_ERROR_BYTES = 64 * 1024;

/** Reads a copy of the body, so the caller still has `response` whole. */
export async function refusesApiKey(response: Response): Promise<boolean> {
  if (response.status !== 400) return response.status === 401;
  try {
    const body = asRecordOrNull(JSON.parse(await readStart(response.clone())));
    const details = asRecordOrNull(body?.error)?.details;
    return (
      Array.isArray(details) &&
      details.some((detail) => asRecordOrNull(detail)?.reason === "API_KEY_INVALID")
    );
  } catch {
    return false;
  }
}

/** The body as text, cut past {@link MAX_ERROR_BYTES}. */
async function readStart(copy: Response): Promise<string> {
  if (!copy.body) return "";
  const reader = copy.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (let bytes = 0; bytes <= MAX_ERROR_BYTES;) {
    const { value, done } = await reader.read();
    if (done) return text;
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  // Not awaited: a copy's cancel settles only once the original is read or cancelled too.
  void reader.cancel().catch(() => {});
  return text;
}

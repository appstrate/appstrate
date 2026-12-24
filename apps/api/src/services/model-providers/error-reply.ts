// SPDX-License-Identifier: Apache-2.0

/** A provider's error is a few hundred bytes, sent at once: past either bound it is not one. */
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_ERROR_WAIT_MS = 2_000;

/**
 * The JSON body of a provider's error, read from a copy: `response` is still whole for its caller.
 * Undefined when the body is not JSON, or could not be read within the bounds.
 */
export async function readErrorReply(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await readStart(response.clone()));
  } catch {
    return undefined;
  }
}

async function readStart(copy: Response): Promise<string> {
  if (!copy.body) return "";
  const reader = copy.body.getReader();
  // Not awaited: a copy's cancel settles only once the original is read or cancelled too. It
  // ends the pending read at once, so what came before the bound is still returned.
  const stop = () => void reader.cancel().catch(() => {});
  const timer = setTimeout(stop, MAX_ERROR_WAIT_MS);
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (let bytes = 0; bytes <= MAX_ERROR_BYTES;) {
      const { value, done } = await reader.read();
      if (done) return text;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    stop();
    return text;
  } finally {
    clearTimeout(timer);
  }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/** How a loop this process hosts reaches the platform: a dispatch that opens no socket. */

type Dispatch = (request: Request) => Promise<Response>;

/**
 * Origin of the URLs dispatched in process, which are routed on their path alone: a request that
 * missed its dispatch would fail to resolve rather than reach a server of this machine.
 */
export const IN_PROCESS_PLATFORM_ORIGIN = "http://in-process-runs.appstrate.invalid";

const asFetch = (call: Dispatch) =>
  ((input: string | URL | Request, init?: RequestInit) =>
    call(
      input instanceof Request ? new Request(input, init) : new Request(String(input), init),
    )) as typeof fetch;

/**
 * A dispatch into this process that lets its caller go as a closed socket would: refused once
 * aborted, rejected the moment the caller aborts while it waits, and the answer's body cancelled
 * when the caller aborts before or while reading it. The handler is not interrupted: the llm-proxy
 * finishes its upstream call and meters it in full (its metering reads a branch of the upstream
 * body of its own).
 */
const abortable =
  (dispatch: Dispatch): Dispatch =>
  (request) => {
    const { signal } = request;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      dispatch(request).then(
        (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(releasedOnAbort(response, signal));
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };

/** `response`, whose body is cancelled once `signal` aborts: nothing is buffered for nobody. */
function releasedOnAbort(response: Response, signal: AbortSignal): Response {
  const source = response.body;
  if (!source) return response;
  if (signal.aborted) {
    void source.cancel(signal.reason).catch(() => {});
    return response;
  }
  const reader = source.getReader();
  const release = () => void reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener("abort", release, { once: true });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (!done) return controller.enqueue(value);
      signal.removeEventListener("abort", release);
      if (signal.aborted) controller.error(signal.reason);
      else controller.close();
    },
    cancel(reason) {
      signal.removeEventListener("abort", release);
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** `dispatch` as a `fetch` of this process, which lets its caller go ({@link abortable}). */
export const inProcessFetch = (dispatch: Dispatch): typeof fetch => asFetch(abortable(dispatch));

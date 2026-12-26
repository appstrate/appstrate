// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * What the model requests of a loop this process hosts travel on. The composition hands it the
 * platform app (`index.ts`, and the test app in tests); its own module so that hand-over needs
 * no import of the executor.
 */

export interface InProcessRunTransport {
  /**
   * This process's run llm-proxy: the platform app re-entered in process. No socket is opened,
   * so the run token and the prompt never meet an HTTP proxy of the environment (`HTTP_PROXY`).
   */
  platform: typeof fetch;
  /** A subscription's provider, which the loop calls directly. */
  provider: typeof fetch;
}

type Dispatch = (request: Request) => Promise<Response>;

/**
 * Origin of the run llm-proxy's URLs. The platform dispatcher routes on their path alone; a
 * request that missed it would fail to resolve rather than reach a server of this machine.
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
 * when the caller aborts before or while reading it. The handler is not interrupted: the run
 * llm-proxy finishes its upstream call and meters it in full (its metering reads a branch of the
 * upstream body of its own).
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

/**
 * The mark this process's dispatch puts on a request: drawn at random per process and never sent
 * over a socket, so a request that carries it was made here. The run llm-proxy serves only such
 * requests ({@link isInProcessDispatch}): its one caller is this process's loop, and a run token
 * held elsewhere (by a run's sandbox) must not buy inference on the organization's key.
 */
const IN_PROCESS_MARK_HEADER = "x-appstrate-in-process";
const IN_PROCESS_MARK = crypto.randomUUID();

/** `request`, carrying this process's dispatch mark. */
function markedInProcess(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.set(IN_PROCESS_MARK_HEADER, IN_PROCESS_MARK);
  return new Request(request, { headers });
}

/** Whether `request` was dispatched by this process (compared in constant time). */
export function isInProcessDispatch(request: Request): boolean {
  const mark = request.headers.get(IN_PROCESS_MARK_HEADER);
  if (mark === null || mark.length !== IN_PROCESS_MARK.length) return false;
  let diff = 0;
  for (let i = 0; i < mark.length; i++) diff |= mark.charCodeAt(i) ^ IN_PROCESS_MARK.charCodeAt(i);
  return diff === 0;
}

const uncomposed: InProcessRunTransport = {
  platform: asFetch(() =>
    Promise.reject(new Error("In-process runs were handed no platform app at composition")),
  ),
  provider: asFetch((request) => fetch(request)),
};

let current = uncomposed;

/** Hand in-process runs their transport (`null`: none); returns the previous one. */
export function setInProcessRunTransport(
  next: { platform: Dispatch; provider: Dispatch } | null,
): InProcessRunTransport {
  const previous = current;
  current = next
    ? {
        platform: inProcessFetch((request) => next.platform(markedInProcess(request))),
        provider: asFetch(next.provider),
      }
    : uncomposed;
  return previous;
}

export function inProcessRunTransport(): InProcessRunTransport {
  return current;
}

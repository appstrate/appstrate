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
   * so the run token and the prompt never meet an HTTP proxy of the environment
   * (`HTTP_PROXY`), which a container's sidecar never inherited either.
   */
  platform: typeof fetch;
  /** A subscription's provider, which the loop calls directly as the sidecar would. */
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
    ? { platform: asFetch(next.platform), provider: asFetch(next.provider) }
    : uncomposed;
  return previous;
}

export function inProcessRunTransport(): InProcessRunTransport {
  return current;
}

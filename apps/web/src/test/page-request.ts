// SPDX-License-Identifier: Apache-2.0

const RealRequest = globalThis.Request;

/** A browser resolves `/api/…` against the page; the test runner has no page. */
export class PageRequest extends RealRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(
      typeof input === "string" && input.startsWith("/") ? `http://localhost${input}` : input,
      init,
    );
  }
}

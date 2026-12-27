// SPDX-License-Identifier: Apache-2.0

/**
 * RFC 9457 problem-details error thrown by the typed OpenAPI client
 * (`src/api/client.ts`) on any non-2xx response, so React Query errors are
 * `instanceof ApiError` with `code`/`status`/`requestId`.
 */
export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    /** RFC 9457 `errors` — the field-level items, polymorphic by `code`. */
    public errors?: unknown[],
    /** RFC 9457 §3.2 extension members (`member_count`, `active_version`, `version_ref`). */
    public details?: Record<string, unknown>,
    public requestId?: string,
    /**
     * RFC 9457 `param` — the request member the error is about, dotted from the
     * request root (`input.folder`, `locked_fields.folder`). Populated by the
     * error factories in `@appstrate/core/api-errors`; the surfacing layer uses
     * it to name the offending field in a translated message.
     */
    public param?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Whether asking again can change the answer: a non-`ApiError` carries no answer from the API. */
export function isTransientError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status >= 500 || error.status === 408 || error.status === 429;
}

/** Whether a read failed for want of the resource, or of the right to read it. */
export const isUnreadable = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

/** A read whose 404 means "none": `null` instead of the error. */
export async function nullOn404<T>(read: () => Promise<T | undefined>): Promise<T | null> {
  try {
    return (await read()) ?? null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

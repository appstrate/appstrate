// SPDX-License-Identifier: Apache-2.0

/**
 * One page of a transcript as the API serves it (`GET /api/runs/{id}/transcript`, the chat's
 * `GET …/sessions/{id}/transcript`): the position a client resumes after, and the page itself. In
 * core because a module cannot import from the platform's source tree.
 */

import type { Context } from "hono";
import { z } from "zod";
import { invalidRequest } from "./api-errors.ts";
import { listResponse, parseListLimit } from "./list-query.ts";
import { setAfterLinkHeader } from "./pagination-link.ts";
import { toPublicTranscriptEntry, type TranscriptEntry } from "./transcript.ts";

/** An entry position as a client sends it (`?after=`, `Last-Event-ID`): int8-safe digits. */
const POSITION = /^(0|[1-9][0-9]{0,15})$/;

/**
 * The position `raw` names; `undefined` when absent or empty. Anything else is a 400 naming
 * `param`: a position comes from this API, never from a stale bookmark.
 */
export function parseTranscriptPosition(
  raw: string | undefined,
  param: string,
): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const position = POSITION.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(position)) {
    throw invalidRequest(`${param} must be an entry id (a non-negative integer)`, param);
  }
  return position;
}

/** The query of a transcript page; the values are `respondTranscriptPage`'s to check. */
export const transcriptPageQuerySchema = z.strictObject({
  after: z.string().optional(),
  limit: z.string().optional(),
});

/**
 * The page after `?after=` (the last entry id the caller holds), at most `?limit=`, as the API
 * serves entries (no reasoning signature), in the list envelope; a `Link: rel="next"` rooted on
 * `publicOrigin` when more follow. `list` reads the stored entries after a position, in order.
 */
export async function respondTranscriptPage(
  c: Context,
  publicOrigin: string,
  list: (page: { afterId?: number | undefined; limit: number }) => Promise<TranscriptEntry[]>,
): Promise<Response> {
  const afterId = parseTranscriptPosition(c.req.query("after"), "after");
  const limit = parseListLimit(c, { defaultLimit: 200, maxLimit: 1000 });
  // One row over the page tells `hasMore` without a COUNT.
  const rows = await list({ afterId, limit: limit + 1 });
  const hasMore = rows.length > limit;
  const entries = (hasMore ? rows.slice(0, limit) : rows).map(toPublicTranscriptEntry);
  const lastId = entries.at(-1)?.id;
  setAfterLinkHeader({
    c,
    publicOrigin,
    hasMore,
    lastId: lastId === undefined ? undefined : Number(lastId),
  });
  return c.json(listResponse(entries, { hasMore }));
}

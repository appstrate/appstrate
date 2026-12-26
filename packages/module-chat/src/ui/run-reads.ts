// SPDX-License-Identifier: Apache-2.0

/**
 * What the chat reads of the runs a conversation launched: their rows, the files they produced, the
 * runs below one. A thread shows any number of runs, so the rows and the files asked for together
 * share one request (`gathered`).
 */

import { readAllPages } from "@appstrate/ui/keyset-paging";
import type { ChatTransport } from "./runtime-context.ts";
import {
  parseFilePage,
  parseRunPage,
  producedFilesOf,
  type ChatRunFile,
  type RunUpdate,
} from "./run-events.ts";

/** The lists' largest page, and the most ids their filters take: a page holds every row asked for. */
const PAGE_SIZE = 100;

const RUN_FIELDS = [
  "id",
  "status",
  "error",
  "packageId",
  "agent_name",
  "duration",
  "tool_call_count",
  "sub_runs",
  "previous_response_id",
  "answered",
  "answered_by_run_id",
].join(",");

/** Every row of an organization list under `filters`: it holds what the reader may read, whatever its space. */
function readList<T extends { id: string }>(
  { request, orgId }: ChatTransport,
  list: "runs" | "files",
  filters: Record<string, string>,
  parsePage: (body: unknown) => { data: T[]; hasMore: boolean },
): Promise<T[]> {
  return readAllPages(async (startingAfter) => {
    const query = new URLSearchParams({
      ...filters,
      limit: String(PAGE_SIZE),
      ...(startingAfter ? { startingAfter } : {}),
    });
    const answer = await request(`/api/orgs/${encodeURIComponent(orgId)}/${list}?${query}`);
    return parsePage(await answer.json());
  });
}

/** The runs below the root `rootId`, at every depth. */
export function readRunsBelow(transport: ChatTransport, rootId: string): Promise<RunUpdate[]> {
  return readList(transport, "runs", { root_run_id: rootId, fields: RUN_FIELDS }, parseRunPage);
}

/**
 * `read`, one id at a time: the ids asked for before the next timer make one call. A timer rather
 * than a microtask, as a thread's lines may mount in several commits, and retry from timers of
 * their own.
 */
function gathered<T>(
  read: (ids: string[]) => Promise<(id: string) => T>,
): (id: string) => Promise<T> {
  let open: { ids: Set<string>; answer: Promise<(id: string) => T> } | undefined;
  return async (id) => {
    if (!open || open.ids.size === PAGE_SIZE) {
      const ids = new Set<string>();
      const left = new Promise<void>((resolve) => setTimeout(resolve, 0));
      const answer = left.then(() => {
        if (open?.ids === ids) open = undefined;
        return read([...ids]);
      });
      open = { ids, answer };
    }
    open.ids.add(id);
    return (await open.answer)(id);
  };
}

export interface RunReads {
  /** A run's row; `undefined` for a run the reader does not read. */
  row: (runId: string) => Promise<RunUpdate | undefined>;
  /** The files a run produced. */
  files: (runId: string) => Promise<ChatRunFile[]>;
}

const readsOf = new WeakMap<ChatTransport, RunReads>();

/** The gathered reads of `transport`: the lines sharing it share their requests. */
export function runReadsOf(transport: ChatTransport): RunReads {
  let reads = readsOf.get(transport);
  if (!reads) {
    reads = {
      row: gathered(async (ids) => {
        const filters = { id: ids.join(","), fields: RUN_FIELDS };
        const rows = await readList(transport, "runs", filters, parseRunPage);
        const byId = new Map(rows.map((row) => [row.id, row]));
        return (id) => byId.get(id);
      }),
      files: gathered(async (ids) => {
        const filters = { runId: ids.join(","), purpose: "agent_output" };
        const rows = await readList(transport, "files", filters, parseFilePage);
        return (id) => producedFilesOf(rows, id);
      }),
    };
    readsOf.set(transport, reads);
  }
  return reads;
}

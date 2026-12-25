// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  runTranscriptSource,
  type RunTranscriptPageReader,
} from "../src/transcript/run-transcript.ts";
import { TRANSCRIPT_PAGE } from "../src/transcript/use-transcript.ts";

describe("runTranscriptSource", () => {
  const scope = { orgId: "org_1", spaceId: "spc_1" };

  it("reads pages through the host's reader, in the run's scope", async () => {
    const calls: unknown[] = [];
    const readPage: RunTranscriptPageReader = async (runId, query, at) => {
      calls.push({ runId, query, at });
      return { data: [], hasMore: false };
    };
    const source = runTranscriptSource("run_1", scope, readPage);
    expect(await source.loadPage(null)).toEqual({ data: [], hasMore: false });
    await source.loadPage("42");
    expect(calls).toEqual([
      { runId: "run_1", query: { after: null, limit: TRANSCRIPT_PAGE }, at: scope },
      { runId: "run_1", query: { after: "42", limit: TRANSCRIPT_PAGE }, at: scope },
    ]);
  });

  it("passes on a run the reader cannot see", async () => {
    const source = runTranscriptSource("run_1", scope, async () => null);
    expect(await source.loadPage(null)).toBeNull();
  });

  it("follows the run's realtime transcript after the last entry held, preview included", () => {
    const source = runTranscriptSource("run_1", { ...scope, viewAs: "member" }, async () => null);
    const url = new URL(source.streamUrl!("7"), "http://x");
    expect(url.pathname).toBe("/api/realtime/transcript");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      runId: "run_1",
      orgId: "org_1",
      spaceId: "spc_1",
      after: "7",
    });
    expect(url.searchParams.size).toBe(5);
  });

  it("opens no stream for a run known to be over, still the same transcript", () => {
    const over = runTranscriptSource("run_1", scope, async () => null, { over: true });
    expect(over.streamUrl).toBeUndefined();
    expect(over.key).toBe(runTranscriptSource("run_1", scope, async () => null).key);
  });

  it("is another transcript for another run, space or preview", () => {
    const key = (runId: string, at: Parameters<typeof runTranscriptSource>[1]) =>
      runTranscriptSource(runId, at, async () => null).key;
    const keys = new Set([
      key("run_1", scope),
      key("run_2", scope),
      key("run_1", { ...scope, spaceId: "spc_2" }),
      key("run_1", { ...scope, viewAs: "member" }),
    ]);
    expect(keys.size).toBe(4);
  });
});

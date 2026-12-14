// SPDX-License-Identifier: Apache-2.0

/**
 * The server ends the organization stream when the caller's grants may have moved, and a refused
 * reconnect stops it for good: a drop must re-read the spaces and the organizations (what
 * `channels` derives from), or the UI keeps the stale grants until focus or navigation.
 */

import { describe, it, expect } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { trackStreamGaps } from "../use-global-run-sync.ts";

// The listing `useSpaces` reads, and the pinned key `useOrgs` reads the org role from.
const SPACES = '["get","/api/spaces"]';
const ORGS = '["orgs"]';

function open() {
  const keys: string[] = [];
  const qc = new QueryClient();
  qc.invalidateQueries = ((filters: { queryKey?: readonly unknown[] }) => {
    if (filters.queryKey) keys.push(JSON.stringify(filters.queryKey));
    return Promise.resolve();
  }) as QueryClient["invalidateQueries"];
  const count = (key: string) => keys.filter((k) => k === key).length;
  return { stream: trackStreamGaps(() => qc, "org_1", "org_1/viewer"), count };
}

describe("a dropped organization stream", () => {
  it("re-reads nothing on a first connect", () => {
    const { stream, count } = open();
    stream.connected(0);
    expect(count(SPACES)).toBe(0);
    expect(count(ORGS)).toBe(0);
  });

  it("re-reads the spaces and the organizations before reconnecting", () => {
    const { stream, count } = open();
    stream.connected(0);
    stream.missed(1_000);
    expect(count(SPACES)).toBe(1);
    expect(count(ORGS)).toBe(1);
  });

  it("does not re-read them at every attempt of a backoff loop", () => {
    const { stream, count } = open();
    stream.missed(1_000);
    stream.missed(2_000);
    stream.missed(3_000);
    expect(count(SPACES)).toBe(1);
    stream.missed(12_000);
    expect(count(SPACES)).toBe(2);
    expect(count(ORGS)).toBe(2);
  });
});

// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { client } from "../../api/client";
import { ApiError } from "../../api/errors";
import { readRunTranscriptPage } from "../use-run-transcript";

describe("readRunTranscriptPage", () => {
  let get: ReturnType<typeof spyOn> | undefined;
  afterEach(() => get?.mockRestore());

  it("reads a page of the run's transcript in the run's space", async () => {
    get = spyOn(client, "GET").mockResolvedValue({
      data: { object: "list", data: [{ id: "8" }], hasMore: true },
    });
    const page = await readRunTranscriptPage(
      "run_1",
      { after: "7", limit: 500 },
      { orgId: "org_1", spaceId: "spc_b" },
    );
    expect(page).toEqual({ object: "list", data: [{ id: "8" }], hasMore: true } as never);
    expect(get.mock.calls[0]).toEqual([
      "/api/runs/{id}/transcript",
      {
        params: {
          path: { id: "run_1" },
          query: { after: "7", limit: 500 },
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_b" },
        },
      },
    ]);
  });

  it("reads a run it cannot see as none, and lets any other failure through", async () => {
    get = spyOn(client, "GET").mockRejectedValue(new ApiError("not_found", "nope", 404));
    expect(
      await readRunTranscriptPage(
        "run_1",
        { after: null, limit: 500 },
        { orgId: "o", spaceId: "s" },
      ),
    ).toBeNull();
    get.mockRejectedValue(new ApiError("internal", "boom", 500));
    await expect(
      readRunTranscriptPage("run_1", { after: null, limit: 500 }, { orgId: "o", spaceId: "s" }),
    ).rejects.toBeInstanceOf(ApiError);
  });
});

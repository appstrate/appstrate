// SPDX-License-Identifier: Apache-2.0

/** The bell's « Tout marquer comme lu »: its requests (`markAllReadIn`). */

import { describe, expect, it, spyOn } from "bun:test";
import { createElement } from "react";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { SpaceScopedInit } from "../../lib/mark-all-read.ts";

installSpaStorage();

const { client } = await import("../../api/client.ts");
const { render } = await import("../../test/render.tsx");
const { useMarkAllRead } = await import("../use-notifications.ts");

describe("useMarkAllRead", () => {
  it("sends one request per space listed, each naming its own", async () => {
    const put = spyOn(client, "PUT").mockResolvedValue({ data: undefined });
    const box: { mutation?: ReturnType<typeof useMarkAllRead> } = {};
    function Probe() {
      box.mutation = useMarkAllRead();
      return null;
    }
    try {
      render(createElement(Probe));
      await box.mutation!.mutateAsync(["spc_a", "spc_b"]);
      expect(
        put.mock.calls.map((call) => [
          String(call[0]),
          (call[1] as SpaceScopedInit).params.header["X-Space-Id"],
        ]),
      ).toEqual([
        ["/api/notifications/read-all", "spc_a"],
        ["/api/notifications/read-all", "spc_b"],
      ]);
    } finally {
      put.mockRestore();
    }
  });
});

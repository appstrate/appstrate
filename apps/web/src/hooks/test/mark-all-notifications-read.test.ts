// SPDX-License-Identifier: Apache-2.0

/** The bell's « Tout marquer comme lu »: its requests (`markAllReadIn`). */

import { describe, expect, it, spyOn } from "bun:test";
import { createElement } from "react";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { SpaceScopedInit } from "../../lib/mark-all-read.ts";

installSpaStorage();

const { client } = await import("../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { useMarkAllRead } = await import("../use-notifications.ts");

describe("useMarkAllRead", () => {
  it.each([true, false])("sends one request per space entered (spanning: %p)", async (spanning) => {
    const put = spyOn(client, "PUT").mockResolvedValue({ data: undefined });
    const box: { mutation?: ReturnType<typeof useMarkAllRead> } = {};
    function Probe() {
      box.mutation = useMarkAllRead([]);
      return null;
    }
    try {
      renderInSpace(createElement(Probe), {
        spanning,
        queryClient: memberSpaceClient([
          testSpace("spc_a", []),
          testSpace("spc_b", []),
          // Listed, never entered: it sends the reader nothing.
          { ...testSpace("spc_c", []), access: "none" },
        ]),
      });
      await box.mutation!.mutateAsync();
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

  it("is unavailable until the spaces are known: it would send nothing", () => {
    const unavailable = (queryClient: ReturnType<typeof memberSpaceClient>) => {
      let said: boolean | undefined;
      function Probe() {
        said = useMarkAllRead([]).unavailable;
        return null;
      }
      renderInSpace(createElement(Probe), { spanning: true, queryClient });
      return said;
    };
    const unknown = memberSpaceClient([]);
    unknown.removeQueries({ queryKey: ["get", "/api/spaces"] });
    expect(unavailable(unknown)).toBe(true);
    expect(unavailable(memberSpaceClient([testSpace("spc_a", [])]))).toBe(false);
  });
});

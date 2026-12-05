// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { connectionShareTargets } from "../connection-share-targets";

const row = (id: string) => ({ id, name: `row ${id}` });
const listed = (id: string) => ({ id, name: `listed ${id}`, personal: false });

describe("connectionShareTargets", () => {
  it("lists shareable spaces first, then the shared ones that are no longer shareable", () => {
    const targets = connectionShareTargets(undefined, [row("a"), row("b")], [row("b"), row("c")]);
    expect(targets.map((s) => s.id)).toEqual(["a", "b", "c"]);
  });

  it("offers a space once when it is both shareable and shared", () => {
    expect(connectionShareTargets(undefined, [row("a")], [row("a")])).toHaveLength(1);
  });

  it("draws a listed space from the listing and keeps the row's name for the others", () => {
    const targets = connectionShareTargets([listed("a")], [row("a")], [row("c")]);
    expect(targets).toEqual([listed("a"), row("c")]);
  });
});

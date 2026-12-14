// SPDX-License-Identifier: Apache-2.0

/**
 * « Dupliquer » is offered while some space grants writing the type; the space itself is asked in
 * the name dialog (`ForkPackageModal`), so across spaces the deed never greys for want of one.
 */

import { describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage();

const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { usePackageFork } = await import("../package-detail/use-package-fork.tsx");

function Probe() {
  const { deed } = usePackageFork("@acme/reporter", "skill");
  return <p>{`${deed.offered}|${deed.disabled ? "disabled" : ""}`}</p>;
}

const WRITER = (id: string) => testSpace(id, ["skills:read", "skills:write"]);
const READER = testSpace("spc_c", ["skills:read"]);

const forkDeed = (spanning: boolean, spaces: ReturnType<typeof testSpace>[]) =>
  renderInSpace(<Probe />, { spanning, queryClient: memberSpaceClient(spaces) });

describe("the fork deed", () => {
  it("is offered across spaces while some space grants writing, however many", () => {
    expect(forkDeed(true, [WRITER("spc_a"), WRITER("spc_b"), READER])).toContain("<p>true|</p>");
    expect(forkDeed(true, [WRITER("spc_a"), READER])).toContain("<p>true|</p>");
  });

  it("is not offered across spaces where none grants writing", () => {
    expect(forkDeed(true, [READER])).toContain("<p>false|</p>");
  });

  it("CONTROL: follows the working space with a space selected", () => {
    expect(forkDeed(false, [WRITER("spc_a"), READER])).toContain("<p>true|</p>");
    expect(forkDeed(false, [testSpace("spc_a", ["skills:read"]), WRITER("spc_b")])).toContain(
      "<p>false|</p>",
    );
  });
});

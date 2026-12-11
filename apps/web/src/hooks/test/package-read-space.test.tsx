// SPDX-License-Identifier: Apache-2.0

/**
 * A package's page under « Tous les espaces » reads it in a space derived from the package alone:
 * a fresh load in a new tab, with no space remembered and none acting, renders the same page.
 */

import { describe, expect, it } from "bun:test";
import { Route, Routes } from "react-router-dom";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage();

const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { ACROSS_SPACES, agentsKeys } = await import("../../lib/query-keys.ts");
const { usePackageReadSpace } = await import("../use-package-read-space.ts");
const { useCurrentSpaceId } = await import("../use-scope.ts");
const { PackageReadSpace } = await import("../../components/package-read-space.tsx");

const PERSONAL = { ...testSpace("spc_me", ["agents:read"], "Moi"), personal: true };
const SPACES = [testSpace("spc_b", ["agents:read"]), testSpace("spc_c", ["agents:read"]), PERSONAL];
const ROW = { id: "@acme/reporter", space_ids: ["spc_c", "spc_b"], home_space_id: "spc_c" };

function Probe() {
  const read = usePackageReadSpace("agent", "@acme/reporter");
  return <p>{`${read.pending}:${read.spaceId}`}</p>;
}

function InPage() {
  return <p>{`page:${useCurrentSpaceId()}`}</p>;
}

/** A fresh tab at the agent's page under `all`: no acting space, nothing remembered. */
function freshLoad(node: React.ReactElement, rows?: unknown[]) {
  const queryClient = memberSpaceClient(SPACES);
  if (rows) queryClient.setQueryData(agentsKeys.list("org_1", ACROSS_SPACES), rows);
  return renderInSpace(
    <Routes>
      <Route path="/o/:org/s/:space/agents/:scope/:name" element={node} />
    </Routes>,
    { queryClient, overview: true, spaceId: null, readSpace: false, rest: "agents/@acme/reporter" },
  );
}

describe("a package page's read space on a fresh load of « Tous les espaces »", () => {
  it("waits for the organization's index, then reads in the package's home", () => {
    expect(freshLoad(<Probe />)).toContain("true:null");
    expect(freshLoad(<Probe />, [ROW])).toContain("false:spc_c");
  });

  it("falls back to the reader's personal space when it holds the package and the home is not readable", () => {
    const row = { ...ROW, space_ids: ["spc_b", "spc_me"], home_space_id: "spc_gone" };
    expect(freshLoad(<Probe />, [row])).toContain("false:spc_me");
  });

  it("is what every read of the page reads in", () => {
    const html = freshLoad(
      <PackageReadSpace type="agent" pending={<p>pending</p>}>
        <InPage />
      </PackageReadSpace>,
      [ROW],
    );
    expect(html).toContain("page:spc_c");
  });

  it("is not-found for a package the reader reads in no space", () => {
    const html = freshLoad(
      <PackageReadSpace type="agent" pending={<p>pending</p>}>
        <InPage />
      </PackageReadSpace>,
      [],
    );
    expect(html).not.toContain("page:");
    expect(html).not.toContain("pending");
  });
});

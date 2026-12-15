// SPDX-License-Identifier: Apache-2.0

/**
 * A package's page under « Tous les espaces » reads it in a space derived from the package alone,
 * from its library entry: a fresh load in a new tab, with no space remembered and none acting,
 * renders the same page, and a package switched off where it is placed is still read there.
 */

import { describe, expect, it } from "bun:test";
import { Route, Routes } from "react-router";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { ALL_SPACES } from "@appstrate/core/dashboard-addresses";

installSpaStorage();

const { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } =
  await import("../../test/space-context.ts");
const { studioPath } = await import("../../lib/addresses.ts");
const { libraryItem } = await import("../../test/library-item.ts");
const { usePackageReadSpace } = await import("../use-package-read-space.ts");
const { useCurrentSpaceId } = await import("../use-scope.ts");
const { PackageReadSpace } = await import("../../components/package-read-space.tsx");
const { ApiError } = await import("../../api/client.ts");
const i18n = (await import("../../i18n.ts")).default;

const PERSONAL = { ...testSpace("spc_me", ["agents:read"], "Moi"), personal: true };
const SPACES = [testSpace("spc_b", ["agents:read"]), testSpace("spc_c", ["agents:read"]), PERSONAL];
const placed = (spaceId: string, state: "active" | "inactive" = "active") => ({
  space_id: spaceId,
  via: "home" as const,
  state,
  shared_by: null,
});
const ROW = libraryItem({
  id: "@acme/reporter",
  type: "agent",
  home_space_id: "spc_c",
  placements: [placed("spc_c"), placed("spc_b")],
});
const library = (agents: unknown[]) => ({
  packages: { agent: agents, skill: [], integration: [] },
  spaces: [],
});

function Probe() {
  const read = usePackageReadSpace("@acme/reporter");
  return <p>{`${read.pending}:${read.spaceId}`}</p>;
}

function InPage() {
  return <p>{`page:${useCurrentSpaceId()}`}</p>;
}

/** A fresh tab at the agent's page under `all`: nothing remembered. */
function freshLoad(
  node: React.ReactElement,
  rows?: unknown[],
  spacesFailed = false,
  fellBackTo?: { pathname: string; spaceId: string },
) {
  const queryClient = memberSpaceClient(SPACES);
  if (spacesFailed) {
    // As the page sees it once the read failed again: no retry on the render.
    queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
    queryClient
      .getQueryCache()
      .find({ queryKey: ["get", "/api/spaces", { params: { header: { "X-Org-Id": "org_1" } } }] })!
      .setState({
        status: "error",
        fetchStatus: "idle",
        data: undefined,
        error: new ApiError("internal", "boom", 500),
      });
  }
  if (rows)
    queryClient.setQueryData(
      ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
      library(rows),
    );
  return renderInSpace(
    <Routes>
      <Route path="/o/:org/s/:space/agents/:scope/:name" element={node} />
    </Routes>,
    {
      queryClient,
      spanning: true,
      spaceId: null,
      readSpace: false,
      rest: "agents/@acme/reporter",
      readFallback: fellBackTo,
    },
  );
}

describe("a package page's read space on a fresh load of « Tous les espaces »", () => {
  it("waits for the organization's library, then reads in the package's home", () => {
    expect(freshLoad(<Probe />)).toContain("true:null");
    expect(freshLoad(<Probe />, [ROW])).toContain("false:spc_c");
  });

  it("falls back to the reader's personal space when it holds the package and the home is not readable", () => {
    const row = { ...ROW, placements: [placed("spc_b"), placed("spc_me")], home_space_id: null };
    expect(freshLoad(<Probe />, [row])).toContain("false:spc_me");
  });

  it("reads a system package, placed nowhere and homed nowhere, in the reader's personal space", () => {
    const row = { ...ROW, source: "system", home_space_id: null, placements: [] };
    expect(freshLoad(<Probe />, [row])).toContain("false:spc_me");
  });

  it("reads a package placed but switched off everywhere where it is placed", () => {
    const row = { ...ROW, placements: [placed("spc_c", "inactive"), placed("spc_b", "inactive")] };
    expect(freshLoad(<Probe />, [row])).toContain("false:spc_c");
  });

  it("reads in the space the page fell back to, on that page only", () => {
    const page = studioPath({ org: TEST_ORG.slug, space: ALL_SPACES }, "agents/@acme/reporter");
    expect(freshLoad(<Probe />, [ROW], false, { pathname: page, spaceId: "spc_b" })).toContain(
      "false:spc_b",
    );
    // CONTROL: a fallback made on another page leaves the package's home.
    const elsewhere = studioPath({ org: TEST_ORG.slug, space: ALL_SPACES }, "skills");
    expect(freshLoad(<Probe />, [ROW], false, { pathname: elsewhere, spaceId: "spc_b" })).toContain(
      "false:spc_c",
    );
  });

  it("is what every read of the page reads in", () => {
    const html = freshLoad(
      <PackageReadSpace pending={<p>pending</p>}>
        <InPage />
      </PackageReadSpace>,
      [ROW],
    );
    expect(html).toContain("page:spc_c");
  });

  it("is not-found for a package the reader reads in no space", () => {
    const html = freshLoad(
      <PackageReadSpace pending={<p>pending</p>}>
        <InPage />
      </PackageReadSpace>,
      [],
    );
    expect(html).not.toContain("page:");
    expect(html).not.toContain("pending");
  });

  it("reports a failed space listing, instead of calling the page not found", () => {
    const page = (failed: boolean) =>
      freshLoad(
        <PackageReadSpace pending={<p>pending</p>}>
          <InPage />
        </PackageReadSpace>,
        [ROW],
        failed,
      );
    expect(page(true)).toContain(i18n.t("error.generic", { ns: "common" }));
    expect(page(true)).not.toContain("page:");
    // CONTROL: the listing answered, the page reads in the package's home.
    expect(page(false)).toContain("page:spc_c");
  });
});
